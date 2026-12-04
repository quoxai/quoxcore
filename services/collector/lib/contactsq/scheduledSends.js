'use strict';

/**
 * ContactsQ scheduled sends. An outbound SMS/email approved NOW for a named time, delivered by a
 * durable server-side tick (never a browser timer).
 *
 * Lifecycle: pending -> sending -> sent | failed, or pending -> cancelled. Every terminal state RETIRES
 * the job: the encrypted message body is dropped and the row is never picked up again.
 *
 * Loop hygiene (the triad):
 *  - failure accounting is distinct from empty ticks: an idle tick counts nothing; a thrown tick bumps
 *    consecutive_tick_failures and is logged; a failed job is a recorded, notified outcome.
 *  - capped backoff: after a thrown tick the next attempt waits min(30s * 2^(n-1), 5m).
 *  - retirement: each job is claimed atomically exactly once. A job found 'sending' after STALE_MS is
 *    retired as failed 'interrupted' (the provider may or may not have sent it, so it is NEVER re-sent).
 *  - quiet hours DEFER (send_at moves to the end of the window, at most MAX_DEFERRALS times); they do not fail.
 *  - NOT boot-triggered: the interval only arms; a due job sends at the next tick whenever that is.
 *
 * Evidence carries ids, codes and times only. The message body is encrypted under the contact DEK.
 */

const store = require('./store.js');
const cx = require('./crypto.js');
const policy = require('./policy.js');
const sendTime = require('./sendTime.js');
const { policyReasonText } = require('./deliveryReasons.js');

const STALE_MS = 10 * 60 * 1000;
const MAX_DEFERRALS = 5;
const BATCH = 20;
const TICK_BACKOFF_BASE_MS = 30 * 1000;
const TICK_BACKOFF_CAP_MS = 5 * 60 * 1000;
const err = (status, error, extra) => ({ status, json: { error, ...(extra || {}) } });
const nowIso = (ms) => new Date(ms === undefined ? Date.now() : ms).toISOString();

function initScheduled(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS contact_scheduled_sends (
      id                 TEXT PRIMARY KEY,
      org_id             TEXT NOT NULL,
      contact_id         TEXT NOT NULL,
      channel            TEXT NOT NULL CHECK (channel IN ('sms','email')),
      purpose            TEXT NOT NULL,
      status             TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','cancelled')),
      send_at            TEXT NOT NULL,
      original_send_at   TEXT NOT NULL,
      display_tz         TEXT NOT NULL,
      approval_id        TEXT,
      requested_by       TEXT,
      created_at         TEXT NOT NULL,
      claimed_at         TEXT,
      finished_at        TEXT,
      deferred_count     INTEGER NOT NULL DEFAULT 0,
      outcome_code       TEXT,
      outcome_reason     TEXT,
      lease_id           TEXT,
      notified_at        TEXT,
      notify_error       TEXT,
      reason_text_hash   TEXT,
      payload_ciphertext TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_contact_sched_due ON contact_scheduled_sends(status, send_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_sched_approval ON contact_scheduled_sends(org_id, approval_id) WHERE approval_id IS NOT NULL;
  `);
}

function view(r, nowMs) {
  const sendMs = Date.parse(r.send_at);
  return {
    id: r.id, contact_id: r.contact_id, channel: r.channel, purpose: r.purpose, status: r.status,
    send_at: r.send_at, original_send_at: r.original_send_at, display_tz: r.display_tz,
    when: r.status === 'pending' ? sendTime.describeSendAt(sendMs, r.display_tz, nowMs) : null,
    approval_id: r.approval_id || null, deferred_count: r.deferred_count,
    outcome_code: r.outcome_code || null, outcome_reason: r.outcome_reason || null,
    created_at: r.created_at, finished_at: r.finished_at || null, notified: Boolean(r.notified_at),
  };
}

const getRow = (orgId, id) => store.getDb().prepare('SELECT * FROM contact_scheduled_sends WHERE org_id = ? AND id = ?').get(orgId, String(id)) || null;

/** The zone a send time is read and shown in: the one asked for, else the org quiet-hours zone, else the owner's Europe/London. */
function resolveDisplayTz(orgId, requested) {
  if (requested && policy.isValidTz(requested)) return requested;
  try {
    const s = store.getSettings(orgId);
    const z = s && s.default_quiet_hours && s.default_quiet_hours.tz;
    if (z && policy.isValidTz(z) && z !== 'UTC') return z;
  } catch { /* fall through to the default */ }
  return sendTime.DEFAULT_TZ;
}
const displayTz = resolveDisplayTz;

function createScheduledSends({ emit, sendLease, notify, now }) {
  let tickClock = null; // set for the duration of one tick so a pass is consistent with the time it was invoked for
  const clock = () => (tickClock !== null ? tickClock : (typeof now === 'function' ? now() : Date.now()));
  let deliverFactory = null;
  const state = { consecutive_tick_failures: 0, next_tick_at: 0, last_tick_at: null, last_error: null, armed: false };

  /**
   * schedule(ctx, { contact_id, channel, purpose, title, message, reason, send_at, timezone, approvalId })
   * Validates now (a hard refusal today stays a hard refusal), stores the encrypted body, idempotent per approval.
   */
  function schedule(ctx, b) {
    const nowMs = clock();
    if (!['sms', 'email'].includes(b.channel)) return err(400, 'invalid_channel');
    const purpose = b.purpose === undefined || b.purpose === null ? 'service' : b.purpose;
    if (!require('./grants.js').PURPOSES.includes(purpose)) return err(400, 'invalid_purpose');
    if (typeof b.message !== 'string' || !b.message.trim() || b.message.length > 1600) return err(400, 'invalid_message');
    const tz = displayTz(ctx.orgId, b.timezone);
    const at = sendTime.parseSendAt(b.send_at, { tz, nowMs });
    if (!at.ok) return err(400, at.error, { message: at.message });
    const contact = store.getContactRow(ctx.orgId, b.contact_id);
    if (!contact || contact.status === 'erased') return err(404, 'not_found');
    const ident = policy.pickIdentifier(ctx.orgId, contact.id, b.channel);
    if (!ident) return err(409, 'no_identifier', { reason: policyReasonText(['no_identifier'], { name: contact.display_name, channel: b.channel }) });
    if (b.approvalId) {
      const dup = store.getDb().prepare('SELECT * FROM contact_scheduled_sends WHERE org_id = ? AND approval_id = ?').get(ctx.orgId, String(b.approvalId));
      if (dup) return { status: 200, json: { job: view(dup, nowMs), duplicate: true } };
    }
    const pol = policy.evaluate(ctx.orgId, contact, { purpose, channel: b.channel, subject: { type: 'agent' }, identifier: ident, now: nowMs });
    policy.record(emit, ctx, contact.id, { subjectId: ctx.agentId || ctx.userId, purpose, channel: b.channel, result: pol });
    if (pol.decision === 'deny') {
      return err(403, policy.denialErrorCode(pol.reasons), { reasons: pol.reasons, reason: policyReasonText(pol.reasons, { name: contact.display_name, channel: b.channel }) });
    }
    const dek = store.dekFor(contact);
    if (!dek) return err(409, 'contact_shredded');
    const id = store.gid('ss');
    const payload = JSON.stringify({ title: b.title || null, message: b.message, reason: typeof b.reason === 'string' ? b.reason.slice(0, 500) : '' });
    store.getDb().prepare(`
      INSERT INTO contact_scheduled_sends (id, org_id, contact_id, channel, purpose, status, send_at, original_send_at, display_tz, approval_id,
        requested_by, created_at, reason_text_hash, payload_ciphertext)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, ctx.orgId, contact.id, b.channel, purpose, at.iso, at.iso, tz, b.approvalId ? String(b.approvalId) : null,
      ctx.actor === 'agent' ? `agent:${ctx.agentId || 'unknown'}` : `user:${ctx.userId || 'unknown'}`, nowIso(nowMs),
      payload ? require('node:crypto').createHash('sha256').update(payload).digest('hex') : null,
      cx.encryptField(dek, payload, store.bindOf(ctx.orgId, contact.id, `sched:${id}`)));
    emit('quox.contacts.send_scheduled', ctx, { contact_id: contact.id, channel: b.channel, purpose, job_id: id, send_at: at.iso, outcome: 'scheduled' });
    return { status: 201, json: { job: view(getRow(ctx.orgId, id), nowMs) } };
  }

  function list(ctx, q = {}) {
    const statuses = q.status ? String(q.status).split(',') : ['pending', 'sending'];
    const valid = ['pending', 'sending', 'sent', 'failed', 'cancelled'];
    if (!statuses.every((s) => valid.includes(s))) return err(400, 'invalid_status');
    const rows = store.getDb().prepare(
      `SELECT * FROM contact_scheduled_sends WHERE org_id = ? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY send_at ASC LIMIT 200`
    ).all(ctx.orgId, ...statuses);
    const nowMs = clock();
    return { status: 200, json: { jobs: rows.map((r) => view(r, nowMs)) } };
  }

  function cancel(ctx, id) {
    const row = getRow(ctx.orgId, id);
    if (!row) return err(404, 'not_found');
    const info = store.getDb().prepare(
      "UPDATE contact_scheduled_sends SET status = 'cancelled', finished_at = ?, outcome_code = 'cancelled', payload_ciphertext = NULL WHERE org_id = ? AND id = ? AND status = 'pending'"
    ).run(nowIso(clock()), ctx.orgId, row.id);
    if (!info.changes) return err(409, 'not_cancellable', { status: row.status });
    emit('quox.contacts.send_cancelled', ctx, { contact_id: row.contact_id, channel: row.channel, job_id: row.id, outcome: 'cancelled' });
    return { status: 200, json: { job: view(getRow(ctx.orgId, row.id), clock()) } };
  }

  function retire(row, status, code, reason, extra = {}) {
    store.getDb().prepare(
      'UPDATE contact_scheduled_sends SET status = ?, finished_at = ?, outcome_code = ?, outcome_reason = ?, lease_id = COALESCE(?, lease_id), payload_ciphertext = NULL WHERE id = ?'
    ).run(status, nowIso(clock()), code, reason || null, extra.lease_id || null, row.id);
  }

  async function tell(row, ok) {
    const ctx = { orgId: row.org_id, actor: 'service', agentId: 'contactsq-scheduler' };
    const contact = store.getContactRow(row.org_id, row.contact_id);
    const who = (contact && contact.display_name) || 'a contact';
    const chan = row.channel === 'sms' ? 'SMS' : 'email';
    const when = sendTime.formatLocal(Date.parse(row.original_send_at), row.display_tz, clock());
    const title = ok ? `Scheduled ${chan} to ${who} was sent` : `Scheduled ${chan} to ${who} FAILED`;
    const body = ok
      ? `Your ${chan} to ${who}, scheduled for ${when}, went out. Job ${row.id}.`
      : `Your ${chan} to ${who}, scheduled for ${when}, was NOT sent.\n\nReason: ${row.outcome_reason || row.outcome_code}\n\nJob ${row.id}. Fix the cause and schedule it again.`;
    try {
      if (typeof notify !== 'function') throw Object.assign(new Error('notify_unavailable'), { code: 'notify_unavailable' });
      await notify({ orgId: row.org_id, title, body_md: body, payload: { kind: 'contacts_scheduled_send', job_id: row.id, outcome: ok ? 'sent' : 'failed' } });
      store.getDb().prepare('UPDATE contact_scheduled_sends SET notified_at = ? WHERE id = ?').run(nowIso(clock()), row.id);
    } catch (e) {
      const code = (e && typeof e.code === 'string' && /^[a-z0-9_.:-]{1,48}$/.test(e.code)) ? e.code : 'notify_failed';
      store.getDb().prepare('UPDATE contact_scheduled_sends SET notify_error = ? WHERE id = ?').run(code, row.id);
      console.error(`[contactsq] scheduled send ${row.id}: owner notification failed code=${code}`);
    }
    return ctx;
  }

  async function finish(row, ok, code, reason, extra) {
    retire(row, ok ? 'sent' : 'failed', code, reason, extra);
    const done = getRow(row.org_id, row.id);
    emit('quox.contacts.send_job_done', { orgId: row.org_id, actor: 'service', agentId: 'contactsq-scheduler' },
      { contact_id: row.contact_id, channel: row.channel, job_id: row.id, lease_id: done.lease_id || undefined, outcome: ok ? 'sent' : 'failed', reason: ok ? undefined : code });
    await tell(done, ok);
    return done;
  }

  async function process(row) {
    const ctx = { orgId: row.org_id, userId: null, actor: 'agent', isAdmin: false, agentId: (row.requested_by || '').startsWith('agent:') ? row.requested_by.slice(6) : 'contactsq' };
    const contact = store.getContactRow(row.org_id, row.contact_id);
    if (!contact || contact.status === 'erased') return finish(row, false, 'contact_erased', 'the contact was erased before the send time');
    const dek = store.dekFor(contact);
    let payload = null;
    try { payload = dek && row.payload_ciphertext ? JSON.parse(cx.decryptField(dek, row.payload_ciphertext, store.bindOf(row.org_id, row.contact_id, `sched:${row.id}`))) : null; } catch { payload = null; }
    if (!payload) return finish(row, false, 'payload_unavailable', 'the stored message could not be read (contact data shredded or corrupted)');

    const ident = policy.pickIdentifier(row.org_id, contact.id, row.channel);
    const pol = policy.evaluate(row.org_id, contact, { purpose: row.purpose, channel: row.channel, subject: { type: 'agent' }, identifier: ident, now: clock() });
    if (pol.decision === 'deny') {
      return finish(row, false, policy.denialErrorCode(pol.reasons), policyReasonText(pol.reasons, { name: contact.display_name, channel: row.channel }));
    }
    if (pol.reasons.includes('quiet_hours')) {
      const settings = store.getSettings(row.org_id);
      const qhc = store.parseJson(contact.quiet_hours_json, null);
      const win = qhc || settings.default_quiet_hours;
      const tz = (qhc && qhc.tz) || contact.tz || (settings.default_quiet_hours && settings.default_quiet_hours.tz) || 'UTC';
      const end = sendTime.nextQuietEnd(win, clock(), tz);
      if (end && row.deferred_count < MAX_DEFERRALS) {
        store.getDb().prepare("UPDATE contact_scheduled_sends SET status = 'pending', send_at = ?, deferred_count = deferred_count + 1, claimed_at = NULL WHERE id = ?").run(nowIso(end), row.id);
        emit('quox.contacts.send_deferred', { orgId: row.org_id, actor: 'service', agentId: 'contactsq-scheduler' },
          { contact_id: row.contact_id, channel: row.channel, job_id: row.id, send_at: nowIso(end), outcome: 'deferred', reason: 'quiet_hours' });
        return getRow(row.org_id, row.id);
      }
      return finish(row, false, 'quiet_hours', 'quiet hours persisted past the deferral limit, so the message was not sent');
    }

    const deliver = deliverFactory({ ctx, contact_id: row.contact_id, channel: row.channel, title: payload.title, message: payload.message, corr: row.id });
    const res = await sendLease(ctx, { contact_id: row.contact_id, channel: row.channel, purpose: row.purpose, reason: payload.reason || 'scheduled send', grantId: null, deliver });
    const j = res.json || {};
    if (res.status === 200 && j.status === 'sent') return finish(row, true, 'sent', null, { lease_id: j.lease_id });
    if (res.status === 200) return finish(row, false, j.reason_code || 'delivery_failed', j.reason || 'delivery failed with no detail', { lease_id: j.lease_id });
    const codes = Array.isArray(j.reasons) ? j.reasons : [];
    return finish(row, false, j.error || `http_${res.status}`, codes.length ? policyReasonText(codes, { name: contact.display_name, channel: row.channel }) : `send refused: ${j.error || res.status}`);
  }

  /** One scheduler pass. Never throws; a thrown pass is accounted and backed off. */
  async function tick({ nowMs } = {}) {
    const t = nowMs === undefined ? clock() : nowMs;
    if (t < state.next_tick_at) return { skipped: 'backoff' };
    state.last_tick_at = nowIso(t);
    tickClock = t;
    const counts = { due: 0, sent: 0, failed: 0, deferred: 0, reclaimed: 0 };
    try {
      const db = store.getDb();
      for (const r of db.prepare("SELECT * FROM contact_scheduled_sends WHERE status = 'sending' AND claimed_at <= ? LIMIT ?").all(nowIso(t - STALE_MS), BATCH)) {
        const claimed = db.prepare("UPDATE contact_scheduled_sends SET claimed_at = ? WHERE id = ? AND status = 'sending' AND claimed_at = ?").run(nowIso(t), r.id, r.claimed_at);
        if (claimed.changes !== 1) continue;
        await finish(r, false, 'interrupted', 'the collector stopped mid-send, so delivery is unknown; it was NOT re-sent. Check with the recipient before sending again');
        counts.reclaimed += 1;
      }
      const due = db.prepare("SELECT * FROM contact_scheduled_sends WHERE status = 'pending' AND send_at <= ? ORDER BY send_at ASC LIMIT ?").all(nowIso(t), BATCH);
      counts.due = due.length;
      if (due.length && typeof deliverFactory !== 'function') throw Object.assign(new Error('deliver_factory_unavailable'), { code: 'deliver_factory_unavailable' });
      for (const r of due) {
        const claimed = db.prepare("UPDATE contact_scheduled_sends SET status = 'sending', claimed_at = ? WHERE id = ? AND status = 'pending'").run(nowIso(t), r.id);
        if (claimed.changes !== 1) continue;
        let out;
        try {
          out = await process({ ...r, status: 'sending' });
        } catch (e) {
          out = await finish(r, false, 'internal_error', `unexpected error while sending (${(e && e.code) || 'error'}); delivery state unknown, NOT re-sent`);
        }
        if (out.status === 'sent') counts.sent += 1; else if (out.status === 'failed') counts.failed += 1; else counts.deferred += 1;
      }
      state.consecutive_tick_failures = 0;
      state.next_tick_at = 0;
      state.last_error = null;
      if (counts.due || counts.reclaimed) console.log(`[contactsq] scheduled sends tick: due=${counts.due} sent=${counts.sent} failed=${counts.failed} deferred=${counts.deferred} reclaimed=${counts.reclaimed}`);
      return counts;
    } catch (e) {
      state.consecutive_tick_failures += 1;
      state.last_error = (e && e.code) || 'error';
      state.next_tick_at = t + Math.min(TICK_BACKOFF_BASE_MS * 2 ** (state.consecutive_tick_failures - 1), TICK_BACKOFF_CAP_MS);
      console.error(`[contactsq] scheduled sends tick FAILED (consecutive=${state.consecutive_tick_failures}) code=${state.last_error}; next try ${nowIso(state.next_tick_at)}`);
      return { error: state.last_error };
    } finally {
      tickClock = null;
    }
  }

  return {
    schedule, list, cancel, tick, state,
    setDeliverFactory(fn) { deliverFactory = typeof fn === 'function' ? fn : null; },
    hasDeliver: () => typeof deliverFactory === 'function',
    buildDeliver: (args) => deliverFactory(args),
    getJob: (orgId, id) => { const r = getRow(orgId, id); return r ? view(r, clock()) : null; },
  };
}

module.exports = { createScheduledSends, initScheduled, resolveDisplayTz, STALE_MS, MAX_DEFERRALS };
