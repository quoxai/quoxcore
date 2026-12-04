'use strict';

/**
 * CO-P4 ContentQ publish lane (docs/CONTENTQ_P4_CONTRACT.md "Publishing"). NOT a second loop: this is a lane the ONE
 * scheduler loop (lib/xPublishScheduler.js runPublishTick) drives on every tick beside the X scheduled-publish rows,
 * and whose reclaim() that loop runs once at boot. It reuses the X scheduler's MAX_ATTEMPTS and BACKOFF_MINUTES.
 *
 * Per due slot (status scheduled, due_at passed, not backing off):
 *   claim     scheduled -> publishing, attempts + 1 (atomic; a second tick or process cannot also take it)
 *   pre-flight the draft still exists and is not discarded; the payload hash still equals the approved hash (else the
 *             slot goes back to queued, approval cleared, and nothing is sent); the adapter's own checks (credential,
 *             platform limits) and, for X, the cost line recorded in the receipt
 *   publish   through the channel adapter (lib/contentq/adapters.js)
 *   outcome   published | submitted with external id + URL; or a counted failure: capped backoff back to scheduled, or
 *             retired to failed after MAX_ATTEMPTS (or at once when the failure cannot succeed on a retry) with an
 *             inbox notice saying nothing was published. Never a silent retry.
 *
 * LOOP TRIAD: failures are counted apart from empty ticks ({ due: 0 } is idle); backoff is per slot and durable
 * (next_attempt_at), so a restart resumes it; every slot ends published, submitted, failed or cancelled and is never
 * selected again. NO STARTUP-TRIGGERED WORK: due-ness comes from durable due_at. reclaim() at boot only RETIRES slots a
 * crash left in publishing (it is not known whether they reached the channel) and tells a person; it publishes nothing.
 */

const defaultStore = require('./store.js');
const { payloadHash } = require('./queue.js');
const { MAX_ATTEMPTS, BACKOFF_MINUTES } = require('../xScheduledPublish.js');

const INTERRUPTED = 'The collector stopped while this slot was publishing, so it is not known whether it reached the channel. It has NOT been retried, because retrying could publish it twice. Check the channel and resolve this by hand.';

async function defaultFileNotice(orgId, { title, bodyMd }) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
  if (!serviceKey) {
    console.error('[ContentQPublish] INTERNAL_SERVICE_KEY not set, cannot file a failure notice');
    return { ok: false, error: 'INTERNAL_SERVICE_KEY not configured' };
  }
  const { mintInboxItem } = require('../inboxMint.js');
  const r = await mintInboxItem({
    orgId, title, bodyMd, kind: 'info', priority: 'high',
    payload: { source: 'contentq', kind: 'content_publish_failure' },
  }, { authBaseUrl: process.env.AUTH_SERVICE_URL || 'http://auth:3101', serviceKey });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/**
 * @param {object} deps
 * @param {object}   [deps.store]
 * @param {Function} [deps.audit]      storeAuditEnvelope
 * @param {object}    deps.adapters    { x, blog } (lib/contentq/adapters.js)
 * @param {Function} [deps.fileNotice] async (orgId, { title, bodyMd }) -> { ok }
 */
function createContentPublishLane(deps = {}) {
  const store = deps.store || defaultStore;
  const adapters = deps.adapters || {};
  const fileNotice = deps.fileNotice || defaultFileNotice;

  async function emit(slot, intent, payload, type = 'event') {
    if (typeof deps.audit !== 'function') return;
    try {
      await deps.audit({
        type, from: 'service.contentq', to: 'audit.system', intent, corr: `CONTENT_SLOT_${slot.id}`,
        payload: {
          org_id: slot.org_id, slot_id: slot.id, draft_id: slot.draft_id, draft_revision: slot.draft_revision, brand_id: slot.brand_id,
          channel: slot.channel, pillar: slot.pillar || null, payload_sha256: slot.payload_sha256, approved_by: slot.approved_by || null,
          basis: slot.approval_basis || null, approval_id: slot.approval_id || null, grant_id: slot.grant_id || null, ...payload,
        },
      });
    } catch (err) { console.error(`[ContentQPublish] evidence failed (${intent}): ${err.message}`); }
  }

  async function notify(slot, { title, lines }) {
    try {
      const r = await fileNotice(slot.org_id, { title, bodyMd: lines.join('\n') });
      if (!r || !r.ok) console.error(`[ContentQPublish] org=${slot.org_id} slot=${slot.id}: failure notice not filed (${(r && r.error) || 'unknown'})`);
    } catch (err) {
      console.error(`[ContentQPublish] org=${slot.org_id} slot=${slot.id}: failure notice threw (${err.message})`);
    }
  }

  async function fail(slot, error, { retryable, now, detail }) {
    const attempts = slot.attempts;
    const retire = !retryable || attempts >= MAX_ATTEMPTS;
    if (retire) {
      const done = store.transitionSlot(slot.org_id, slot.id, ['publishing'], { status: 'failed', last_error: String(error), next_attempt_at: null }) || slot;
      await emit(done, 'quox.content.fail', { status: 'failed', retired: true, attempts, error: String(error), ...(detail ? { detail } : {}) }, 'error');
      await notify(done, {
        title: `ContentQ ${slot.channel === 'blog' ? 'blog post' : 'X post'} FAILED, nothing was published`,
        lines: [
          `**A scheduled ${slot.channel === 'blog' ? 'blog post' : 'X post'} did not go out.** Nothing was published.`,
          '',
          `Slot \`${slot.id}\` (draft \`${slot.draft_id}\`), due \`${slot.due_at}\`, approved by ${slot.approved_by || '?'}.`,
          '',
          retryable ? `It was given up on after ${attempts} attempts.` : 'This cannot succeed on a retry, so it was not retried.',
          '',
          `Last error: ${error}`,
          ...(detail && detail.posted_before_failure ? ['', `Posts that DID go out before the failure: ${detail.posted_before_failure.join(', ')}. Check the account.`] : []),
          '',
          'Queue the draft again (quox content queue) once the cause is fixed.',
        ],
      });
      console.error(`[ContentQPublish] org=${slot.org_id} slot=${slot.id}: RETIRED after ${attempts} attempt(s), nothing published. ${error}`);
      return { retired: true };
    }
    const backoffMin = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)] ?? BACKOFF_MINUTES[BACKOFF_MINUTES.length - 1];
    const nextAttemptAt = new Date(now.getTime() + backoffMin * 60000).toISOString();
    const back = store.transitionSlot(slot.org_id, slot.id, ['publishing'], { status: 'scheduled', last_error: String(error), next_attempt_at: nextAttemptAt }) || slot;
    await emit(back, 'quox.content.fail', { status: 'scheduled', retired: false, attempts, error: String(error), next_attempt_at: nextAttemptAt }, 'error');
    console.error(`[ContentQPublish] org=${slot.org_id} slot=${slot.id}: attempt ${attempts} failed, retrying after ${nextAttemptAt}. ${error}`);
    return { retired: false };
  }

  async function fireOne(row, now) {
    const slot = store.transitionSlot(row.org_id, row.id, ['scheduled'], { status: 'publishing', attempts: row.attempts + 1 });
    if (!slot) return { skipped: true };
    const adapter = adapters[slot.channel];
    if (!adapter) return { ...(await fail(slot, `No publisher for channel ${slot.channel} on this collector.`, { retryable: false, now })), failed: true };

    const draft = store.getDraft(slot.org_id, slot.draft_id);
    if (!draft || draft.status === 'discarded') {
      return { ...(await fail(slot, 'The draft behind this slot is gone or discarded, so it was not published.', { retryable: false, now })), failed: true };
    }
    // Pre-flight 1: never publish a payload that differs from what was approved.
    const current = payloadHash(draft, slot.channel);
    if (current !== slot.payload_sha256) {
      const back = store.transitionSlot(slot.org_id, slot.id, ['publishing'], {
        status: 'queued', payload_sha256: current, draft_revision: draft.revision, approval_id: null, grant_id: null, approved_by: null,
        approval_basis: null, approved_at: null, receipt: null, next_attempt_at: null,
        last_error: 'The draft changed after approval, so it was not published; approve it again.',
      });
      await emit(slot, 'quox.content.fail', { status: 'queued', retired: false, reason: 'payload_changed_since_approval', current_payload_sha256: current, attempts: slot.attempts }, 'error');
      console.error(`[ContentQPublish] org=${slot.org_id} slot=${slot.id}: payload hash no longer matches the approval, NOT published, back to queued`);
      return { failed: true, requeued: Boolean(back) };
    }
    // Pre-flight 2: the channel's own checks (credential, platform limits) and the cost line.
    let pre;
    try { pre = await adapter.preflight({ slot, draft }); } catch (err) { pre = { ok: false, retryable: true, error: `pre-flight threw: ${err.message}` }; }
    if (!pre || !pre.ok) return { ...(await fail(slot, (pre && pre.error) || 'pre-flight failed', { retryable: pre ? pre.retryable !== false : true, now })), failed: true };

    let out;
    try {
      out = await adapter.publish({ slot, draft, attempt: slot.attempts, approver: slot.approved_by });
    } catch (err) {
      out = { ok: false, retryable: true, error: `publish threw: ${err.message}` };
    }
    if (!out || !out.ok) return { ...(await fail(slot, (out && out.error) || 'publish failed', { retryable: out ? out.retryable !== false : true, now, detail: out && out.detail })), failed: true };

    const publish = {
      at: new Date().toISOString(), attempt: slot.attempts, status: out.status, external_id: out.external_id || null, external_url: out.external_url || null,
      ...(pre.cost_line ? { cost_line: pre.cost_line } : {}), ...(out.detail || {}),
    };
    const receipt = { ...(slot.receipt || {}), publish };
    const done = store.transitionSlot(slot.org_id, slot.id, ['publishing'], {
      status: out.status, external_id: publish.external_id, external_url: publish.external_url, last_error: null, next_attempt_at: null, receipt,
    }) || slot;
    await emit(done, 'quox.content.publish', { status: out.status, external_id: publish.external_id, external_url: publish.external_url, attempts: slot.attempts, ...(pre.cost_line ? { cost_line: pre.cost_line } : {}) });
    console.log(`[ContentQPublish] org=${slot.org_id} slot=${slot.id}: ${out.status} (${publish.external_url || publish.external_id || 'no link'}), approved by ${slot.approved_by} (${slot.approval_basis})`);
    return { fired: true };
  }

  /** One lane tick. Never throws. */
  async function tick(nowArg) {
    const now = nowArg instanceof Date ? nowArg : new Date();
    const due = store.listDueSlots(now);
    const stats = { due: due.length, fired: 0, failed: 0, retired: 0, skipped: 0, requeued: 0 };
    for (const row of due) {
      try {
        const r = await fireOne(row, now);
        if (r.skipped) stats.skipped++;
        else if (r.fired) stats.fired++;
        else {
          stats.failed++;
          if (r.retired) stats.retired++;
          if (r.requeued) stats.requeued++;
        }
      } catch (err) {
        stats.failed++;
        console.error(`[ContentQPublish] org=${row.org_id} slot=${row.id}: tick-level failure, ${err.message}`);
      }
    }
    return stats;
  }

  /** Boot only: retire slots a crash left in publishing, tell a person. Publishes nothing. */
  async function reclaim() {
    const stuck = store.listSlotsInStatus('publishing');
    const out = [];
    for (const row of stuck) {
      const done = store.transitionSlot(row.org_id, row.id, ['publishing'], { status: 'failed', last_error: INTERRUPTED, next_attempt_at: null });
      if (!done) continue;
      out.push(done);
      console.error(`[ContentQPublish] org=${row.org_id} slot=${row.id}: was publishing when the collector stopped. NOT retried, marked failed.`);
      await emit(done, 'quox.content.fail', { status: 'failed', retired: true, reason: 'interrupted', attempts: row.attempts, error: INTERRUPTED }, 'error');
      await notify(done, {
        title: `ContentQ ${row.channel === 'blog' ? 'blog post' : 'X post'} interrupted, please check the channel`,
        lines: [`**Slot \`${row.id}\` was publishing when the collector stopped.**`, '', INTERRUPTED],
      });
    }
    return out;
  }

  return { name: 'contentq', tick, reclaim, fireOne };
}

module.exports = { createContentPublishLane, defaultFileNotice, INTERRUPTED };
