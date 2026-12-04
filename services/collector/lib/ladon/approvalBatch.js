'use strict';

/**
 * AQ-9H LADON Phase 5 (plan v6.2 3.7, A15): which of a person's pending approval cards may be
 * approved together. A READ: it decides nothing. Approving still goes card by card through the
 * ONE decide call (auth inbox respond: requireHumanDecider, step-up for DS-010 classes), which
 * `quox approvals approve <id> [<id> ...]` loops. This only says which cards a person may sweep.
 *
 * Batchable = same org, same requester class, risk at or under LADON_BATCH_RISK_CEILING (low),
 * not expired, not stale, at most LADON_BATCH_MAX_ITEMS (soonest expiry first). A card that needs
 * the step-up PIN is listed and never batchable. When unsure, a card is NOT batchable: the server
 * re-checks everything at decide time, so this view can only ever be stricter than the gate.
 */

const DAY = 24 * 3600 * 1000;
// Same line as the brief composer's WAITING_MAX_MS: an approval older than two weeks is backlog.
const STALE_MS = 14 * DAY;
const RISK_ORDER = ['low'];

/** The card's risk class, from what raised it; priority high or urgent is high. Null when nobody said. */
function riskOf(it) {
  const p = (it && it.payload) || {};
  const ctx = p.approval_context || {};
  const stated = ctx.risk || p.risk || (p.high_risk === true ? 'high' : null);
  if (stated) return String(stated).toLowerCase();
  const pr = String((it && it.priority) || '').toLowerCase();
  if (pr === 'high' || pr === 'urgent') return 'high';
  if (pr === 'low') return 'low';
  return null;
}

/**
 * Mirrors auth's stepUpRequiredFor (lib/stepUp.js) as far as the card itself shows: an approval with
 * priority high or urgent, a high-risk card, or one no signed-in person filed (service-minted) needs
 * the PIN. Auth also treats a card filed by an agent login as needing it; that is decided at decide time.
 */
function needsStepUp(it) {
  if (!it) return true;
  const p = it.payload || {};
  if (p.high_risk === true || riskOf(it) === 'high') return true;
  if (it.kind !== 'approval') return false;
  const pr = String(it.priority || '').toLowerCase();
  if (pr === 'high' || pr === 'urgent') return true;
  return !it.created_by;
}

const expiryOf = (it) => {
  const t = Date.parse((it && (it.due_at || (it.payload && it.payload.expires_at))) || '');
  return Number.isFinite(t) ? t : null;
};

/** Who asked, as a class: the approval source and whether a signed-in login or a service filed it. */
const requesterClass = (a, it) => `${a.source || 'agent'}:${it.created_by ? 'login' : 'service'}`;

/**
 * @param {{approvals: Array}} body auth's open approvals for the person (GET /api/orgs/:org/approvals/open)
 * @param {{orgId, now, maxItems, riskCeiling, whatWords?}} opts
 * @returns {Array<{id, approval_id, what, risk, expires_at, expired, needs_step_up, batchable, why_not_batchable}>}
 */
function batchView(body, { orgId, now = Date.now(), maxItems = 20, riskCeiling = 'low', whatWords } = {}) {
  const words = typeof whatWords === 'function' ? whatWords : (a, it) => a.title || it.title || '';
  const ceiling = RISK_ORDER.includes(riskCeiling) ? riskCeiling : 'low';
  const allowed = RISK_ORDER.slice(0, RISK_ORDER.indexOf(ceiling) + 1);
  const max = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 20;
  const rows = ((body && body.approvals) || []).map((a) => {
    const it = a.item || {};
    const exp = expiryOf(it);
    const created = Date.parse(it.created_at || a.createdAt || '');
    const risk = riskOf(it);
    const stepUp = needsStepUp(it);
    const expired = exp != null && exp <= now;
    let why = null;
    if (String(it.org_id || orgId) !== String(orgId)) why = 'it belongs to another organisation';
    else if (expired) why = 'expired, ask again';
    else if (stepUp) why = 'it needs your step-up PIN, so it is approved on its own';
    else if (!allowed.includes(risk)) why = risk ? `its risk is ${risk}; only ${ceiling} risk is approved together` : `its risk is not stated; only ${ceiling} risk is approved together`;
    else if (Number.isFinite(created) && now - created > STALE_MS) why = 'it is stale (waiting more than two weeks): look at it on its own';
    let what = '';
    try { what = String(words(a, it) || ''); } catch { what = ''; }
    return {
      id: a.id || it.id,
      approval_id: a.approvalId || null,
      what: what || 'an action an agent asked to take',
      risk,
      expires_at: exp != null ? new Date(exp).toISOString() : null,
      expired,
      needs_step_up: stepUp,
      batchable: why === null,
      why_not_batchable: why,
      _class: requesterClass(a, it),
      _exp: exp == null ? Infinity : exp,
    };
  });
  // Same requester class: the class of the soonest-expiring candidate is the batch; then the count cap.
  const cands = rows.filter((r) => r.batchable).sort((a, b) => a._exp - b._exp);
  const cls = cands.length ? cands[0]._class : null;
  let taken = 0;
  for (const r of cands) {
    if (r._class !== cls) { r.batchable = false; r.why_not_batchable = 'a different requester than the batch: approve it on its own or in its own batch'; continue; }
    if (taken >= max) { r.batchable = false; r.why_not_batchable = `over the batch limit of ${max}`; continue; }
    taken += 1;
  }
  return rows.map(({ _class, _exp, ...r }) => r);
}

module.exports = { batchView, needsStepUp, riskOf, STALE_MS };
