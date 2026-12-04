'use strict';

/**
 * AQ-9H LADON: the shared checker behind "a person's choice on an approval card applies their settings".
 * Lifted out of briefSettingsAsks.js (Phase 3 tranche 2c, VULCAN T2c reviewed) unchanged in behaviour, so the
 * office brief schedule (briefSettingsAsks.js, kind 'ladon.brief.settings') and the daily close / weekly review
 * rhythm (rhythmSettingsAsks.js, kind 'ladon.rhythm.settings', Phase 7) run ONE implementation of the rules.
 * The full rules (purpose binding, registrar binding, timing, human responder proof, strict label grammar, the
 * responder's OWN settings written, every non-answer closes without applying, the loop triad) are documented in
 * briefSettingsAsks.js's header; they hold for every kind.
 *
 * A kind is a SPEC:
 *   kind              the exact payload.kind stamp (auth keeps it only on an exact DECISION_KINDS match)
 *   wrongKindReason   the rejection reason for a card without that stamp
 *   presets           { key: { label, patch } }: the server-defined card options
 *   parseChoiceLabel  label -> patch | null, the kind's strict grammar (cross-checked against the preset)
 *   loadStore         () -> the kind's store (registerAsk ... applyAsk, settingsAskStore.js)
 *   logTag            the log prefix, e.g. '[ladon brief]'
 *   witnessValues     settings -> the values (never a label or a name) the witness carries
 */

const ASKS_PER_TICK = 20;
const MAX_ASK_ERRORS = 10;
const MAX_ASK_AGE_MS = 31 * 24 * 3600 * 1000;
const ASK_BACKOFF_BASE_MS = 60 * 1000;
const ASK_BACKOFF_MAX_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10 * 1000;
const OPEN_STATUSES = ['open', 'in_progress', 'waiting'];

/** Is this resolved response a proven person's? (agentIds: the org's agent user ids). */
function isHumanResponse(response, agentIds) {
  const by = response && typeof response.responded_by === 'string' ? response.responded_by.trim() : '';
  if (!by) return false;
  if (/^(service|synthetic|system)(:|$)/i.test(by)) return false;
  if (response.decision_proof !== undefined && response.decision_proof !== 'human_token') return false;
  if (agentIds.has(by)) return false;
  return true;
}

/** The option key on an answered card -> the preset patch, or null (unknown key, or a stored label that is not the preset's exactly). */
function presetFor(spec, options, key) {
  const k = String(key || '');
  if (!Object.prototype.hasOwnProperty.call(spec.presets, k)) return null;
  const preset = spec.presets[k];
  const chosen = (Array.isArray(options) ? options : []).find((o) => o && String(o.key) === k);
  if (!chosen || chosen.label !== preset.label) return null;
  const cross = spec.parseChoiceLabel(chosen.label);
  if (!cross || JSON.stringify(cross) !== JSON.stringify(preset.patch)) return null;
  return { ...preset.patch };
}

/** An auth timestamp (ISO, or SQLite 'YYYY-MM-DD HH:MM:SS' which is UTC) -> ms, or null. */
function authTimeMs(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = v.trim();
  const ms = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(t) ? `${t.replace(' ', 'T')}Z` : t);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The purpose binding (VULCAN T2c FIND 1). Returns null when the card is bound to this ask, else the
 * rejection reason. Runs before the card's state is looked at, so an unrelated card closes at once.
 */
function bindingProblem(spec, item, a) {
  const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
  if (payload.kind !== spec.kind) return spec.wrongKindReason;
  const registrar = typeof a.registrar_user_id === 'string' ? a.registrar_user_id : '';
  if (!registrar) return 'registrar_unknown';
  if (item.created_by !== undefined && item.created_by !== null) {
    if (String(item.created_by) !== registrar) return 'not_created_by_registrar';
  } else if (a.origin !== 'ask') {
    return 'creator_unverified';
  }
  const created = authTimeMs(item.created_at);
  if (created === null) return 'created_at_unknown';
  if (created > a.registered_at) return 'created_after_registration';
  return null;
}

function askBackoffMs(n) {
  return Math.min(ASK_BACKOFF_MAX_MS, ASK_BACKOFF_BASE_MS * 2 ** Math.max(0, n - 1));
}

function createAskChecker(spec, deps = {}) {
  const store = deps.store || spec.loadStore();
  const tag = spec.logTag;
  const doFetch = deps.fetch || ((...a) => fetch(...a));
  const authUrl = () => deps.authServiceUrl || process.env.AUTH_SERVICE_URL || 'http://auth:3101';
  const serviceKey = () => (deps.serviceKey !== undefined ? deps.serviceKey : process.env.INTERNAL_SERVICE_KEY) || '';
  const witness = typeof deps.witness === 'function' ? deps.witness : () => {};

  async function getJson(path) {
    let resp;
    try {
      resp = await doFetch(`${authUrl()}${path}`, {
        headers: { 'x-service-key': serviceKey() },
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined,
      });
    } catch (err) {
      return { ok: false, reason: 'auth_unreachable' };
    }
    if (!resp || !resp.ok) return { ok: false, reason: `auth_http_${(resp && resp.status) || 0}` };
    try { return { ok: true, body: await resp.json() }; } catch { return { ok: false, reason: 'auth_bad_json' }; }
  }

  const isDue = (a, now) => !a.attempts || !a.checked_at || now >= a.checked_at + askBackoffMs(a.attempts);

  function error(key, reason, now, stats) {
    stats.asks_errors += 1;
    const row = store.recordAskError(key, { now, reason });
    if (row && row.attempts >= MAX_ASK_ERRORS) {
      store.closeAsk(key, { state: 'expired', reason: 'retired_after_errors', now });
      stats.asks_retired += 1;
      console.error(`${tag} settings ask org=${key.orgId} approval=${key.approvalId}: RETIRED after ${row.attempts} failed checks (${reason})`);
    } else {
      console.warn(`${tag} settings ask org=${key.orgId} approval=${key.approvalId}: check failed (${reason}), backing off`);
    }
  }

  async function checkOne(a, now, stats, agentCache) {
    const key = { orgId: a.org_id, approvalId: a.approval_id };
    if (now - a.registered_at > MAX_ASK_AGE_MS) {
      store.closeAsk(key, { state: 'expired', reason: 'too_old', now }); stats.asks_expired += 1; return;
    }
    stats.asks_checked += 1;
    const got = await getJson(`/api/internal/orgs/${encodeURIComponent(a.org_id)}/inbox/items/${encodeURIComponent(a.approval_id)}`);
    if (!got.ok) { error(key, got.reason, now, stats); return; }
    const item = got.body && got.body.item;
    if (!item || typeof item !== 'object') { error(key, 'auth_no_item', now, stats); return; }
    if (String(item.org_id || '') !== String(a.org_id) || String(item.id || '') !== String(a.approval_id)) {
      store.closeAsk(key, { state: 'rejected', reason: 'wrong_org', now }); stats.asks_rejected += 1; return;
    }
    const unbound = bindingProblem(spec, item, a);
    if (unbound) { store.closeAsk(key, { state: 'rejected', reason: unbound, now }); stats.asks_rejected += 1; return; }
    const status = String(item.status || '');
    if (OPEN_STATUSES.includes(status)) { store.touchAsk(key, now); stats.asks_pending += 1; return; }
    if (status === 'expired') { store.closeAsk(key, { state: 'expired', reason: 'approval_expired', now }); stats.asks_expired += 1; return; }
    if (status === 'denied' || status === 'cancelled' || status === 'withdrawn') {
      store.closeAsk(key, { state: 'declined', reason: `approval_${status}`, now }); stats.asks_declined += 1; return;
    }
    if (status !== 'resolved') { store.closeAsk(key, { state: 'rejected', reason: 'status_not_understood', now }); stats.asks_rejected += 1; return; }
    const response = item.response && typeof item.response === 'object' ? item.response : {};
    const action = String(response.action || '').toLowerCase();
    if (['deny', 'denied', 'reject', 'rejected', 'withdraw'].includes(action)) {
      store.closeAsk(key, { state: 'declined', reason: 'approval_denied', now }); stats.asks_declined += 1; return;
    }
    if (action !== 'answer') { store.closeAsk(key, { state: 'rejected', reason: 'not_an_answer', now }); stats.asks_rejected += 1; return; }
    const answeredAt = authTimeMs(response.responded_at);
    if (answeredAt === null || answeredAt < a.registered_at) {
      store.closeAsk(key, { state: 'rejected', reason: answeredAt === null ? 'answered_at_unknown' : 'answered_before_registration', now }); stats.asks_rejected += 1; return;
    }

    let agentIds = agentCache.get(a.org_id);
    if (!agentIds) {
      const ag = await getJson(`/api/internal/orgs/${encodeURIComponent(a.org_id)}/agent-users`);
      if (!ag.ok || !ag.body || !Array.isArray(ag.body.users)) { error(key, ag.ok ? 'auth_no_agent_users' : ag.reason, now, stats); return; }
      agentIds = new Set(ag.body.users.map((u) => u && String(u.id)).filter(Boolean));
      agentCache.set(a.org_id, agentIds);
    }
    if (!isHumanResponse(response, agentIds)) {
      store.closeAsk(key, { state: 'rejected', reason: 'responder_not_human', now }); stats.asks_rejected += 1; return;
    }
    const options = item.payload && Array.isArray(item.payload.options) ? item.payload.options : [];
    const patch = presetFor(spec, options, response.option);
    if (!patch) { store.closeAsk(key, { state: 'rejected', reason: 'option_not_understood', now }); stats.asks_rejected += 1; return; }

    const userId = response.responded_by.trim();
    const settings = store.applyAsk(key, { userId, patch, now });
    if (!settings) return;
    stats.asks_applied += 1;
    witness({ approval_id: a.approval_id, applied_user_id: userId, org_id: a.org_id, ...spec.witnessValues(settings) });
  }

  /** One pass over due pending asks (at most ASKS_PER_TICK). Never throws per ask. */
  async function check(now, stats) {
    const agentCache = new Map();
    const due = store.listPendingAsks(ASKS_PER_TICK * 10).filter((a) => isDue(a, now)).slice(0, ASKS_PER_TICK);
    for (const a of due) {
      try { await checkOne(a, now, stats, agentCache); } catch (err) {
        stats.asks_errors += 1;
        console.error(`${tag} settings ask org=${a.org_id} check error:`, err && err.message);
      }
    }
  }

  return { check };
}

module.exports = {
  createAskChecker, isHumanResponse, askBackoffMs, presetFor, bindingProblem, authTimeMs,
  ASKS_PER_TICK, MAX_ASK_ERRORS, MAX_ASK_AGE_MS, ASK_BACKOFF_BASE_MS, ASK_BACKOFF_MAX_MS, FETCH_TIMEOUT_MS, OPEN_STATUSES,
};
