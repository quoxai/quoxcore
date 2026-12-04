'use strict';

/**
 * QINTEL piece 2 (owner 2026-11-27, "the ability to actually propose"): a PERSON drafts a proposal, the twin of the
 * proposals_draft chat tool. `quox proposals draft` and the TUI's /proposals new drive it.
 *
 *   POST /api/v1/proposals/drafts   a person: { title, summary, roadmap_id, stream: { id, name, summary?, tags? },
 *                                   risk?: low|medium|high, sources?: [{ type: finding|opportunity, ref }] }
 *                                   header Idempotency-Key optional (same key + body replays: 200, replay: true)
 *
 * The same validators as the chat tool (proposalsDraftTool.buildBody: title and summary caps, the stream allowlist,
 * risk without critical, validateHandoffAction) and the same store function (createProposalIdempotent). The input is
 * an allowlist: any other field is refused (422) and nothing is written. The org comes from the session only
 * (resolveCallerOrgId), the creator is the person (actorKind human, their user id). Agents and the service key are
 * refused here: an agent drafts through the chat tool, which carries its own caps. A drafter never decides; the
 * author of a proposal cannot decide it (decision.js), so a person who may decide it does so on its card.
 *
 * Caps: the chat tool's own durable limiter (filingCaps.js) and numbers, under the same tool key, so the org's hourly
 * total spans chat and people alike; each person is held to the tool's per-turn cap over its window. Past a cap: 429,
 * nothing written. A replay of an already-filed draft is never refused and uses no slot.
 */

const S = require('./store.js');
const { ctxFrom, personLiveGate, defaultLiveMembership } = require('./routes.js');
const { buildBody, INPUT_KEYS, CAP_TOOL, TURN_CAP, ORG_CAP_PER_HOUR, TURN_WINDOW_MS } = require('../proposalsDraftTool.js');
const CAPS = require('./filingCaps.js');
const { resolveCallerOrgId: realResolveCallerOrgId } = require('../callerOrgScope.js');

const DRAFT_PATH = '/api/v1/proposals/drafts';

function mount(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const resolveOrg = deps.resolveCallerOrgId || realResolveCallerOrgId;
  const liveMembership = deps.liveMembership || defaultLiveMembership;

  app.post(DRAFT_PATH, auth, async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'invalid_input', message: 'send a JSON object' });
    const bad = S.forbiddenProducerFields(body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'a producer supplies content only; these fields are set by the platform', fields: bad });
    const extra = Object.keys(body).filter((k) => !INPUT_KEYS.includes(k));
    if (extra.length) return res.status(422).json({ error: 'draft_field_refused', message: `a draft accepts only ${INPUT_KEYS.join(', ')}; nothing was filed`, fields: extra });
    if (!S.isReady()) return res.status(503).json({ error: 'storage_unavailable' });
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) return res.status(401).json({ error: 'actor_required' });
    if (!ctx.orgId) return res.status(400).json({ error: 'org_context_required' });
    if (ctx.actorKind !== 'human' || !ctx.userId) return res.status(403).json({ error: 'human_required', message: 'only a person drafts here; an agent drafts through the proposals_draft tool' });
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    let built;
    try { built = buildBody(body); } catch (msg) { return res.status(400).json({ error: 'invalid_input', message: String(msg) }); }
    const db = S.handle();
    const idemKey = (req.headers || {})['idempotency-key'];
    let prior = null;
    if (typeof idemKey === 'string' && idemKey.trim()) {
      try {
        prior = db.prepare('SELECT proposal_id FROM proposal_idempotency WHERE org_id = ? AND producer_kind = ? AND producer_id = ? AND idem_key = ?')
          .get(ctx.orgId, 'human', ctx.userId, idemKey.trim());
      } catch { prior = null; }
    }
    let claimId = null;
    if (!prior) {
      let c;
      try { c = CAPS.claim(db, { tool: CAP_TOOL, orgId: ctx.orgId, turnKey: `person:${ctx.userId}`, now: Date.now(), turnCap: TURN_CAP, orgCapPerHour: ORG_CAP_PER_HOUR, turnWindowMs: TURN_WINDOW_MS }); } catch (err) {
        console.error('[Proposals] draft cap claim failed:', err && err.message);
        return res.status(503).json({ error: 'storage_unavailable', message: 'could not record this filing; nothing was filed' });
      }
      if (!c.ok) {
        return res.status(429).json({
          error: 'draft_limit',
          message: c.reason === 'turn'
            ? `you have drafted ${TURN_CAP} proposals in the last hour, the most allowed; nothing was filed, try again later`
            : `this org has drafted ${ORG_CAP_PER_HOUR} proposals in the last hour, the most allowed; nothing was filed, try again later`,
        });
      }
      claimId = c.id;
    }
    try {
      const r = S.createProposalIdempotent(db, ctx, built.body, idemKey);
      if (r.replay) CAPS.release(db, claimId); // a replay is not a new filing
      if (!r.replay && typeof deps.onProposalChanged === 'function') {
        try { Promise.resolve(deps.onProposalChanged()).catch(() => {}); } catch { /* the scheduler catches up */ }
      }
      return res.status(r.replay ? 200 : 201).json({ proposal: r.proposal, replay: r.replay });
    } catch (err) {
      CAPS.release(db, claimId); // nothing new was filed
      if (err instanceof S.ProposalError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
      console.error('[Proposals] draft failed:', err && err.message);
      return res.status(500).json({ error: 'proposals_failed' });
    }
  });
}

module.exports = { DRAFT_PATH, mount };
