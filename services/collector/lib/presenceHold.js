'use strict';
/**
 * DND FAN-OUT (owner 2026-10-28): "sleep means sleep. When I /sleep, /afk, or broadcast I'm going to
 * sleep, queue notification alerts for morning discovery... like a do not disturb setting."
 *
 * While the org owner's presence is 'sleeping', outbound PUSH notifications are QUEUED here (durable,
 * org-scoped, aee.db presence_held_notifications) instead of sent, deduped by title, and delivered as ONE
 * digest message per (channel, recipient) when presence returns to 'present'. Inbox items are not touched
 * (they are the record). Nothing is dropped silently: queue() reports pending / delivered / collapsed counts.
 *
 * EXCEPTION (explicit, the only one): severity 'critical' AND kind 'security' (e.g. a confirmed breach) still pushes.
 *
 * Gated: chat/push channels via notificationService.sendNotification (telegram, discord, slack, msteams,
 * mattermost, rocketchat, google-chat, line, ntfy, pushover, gotify) and the slot bridge render
 * (channel 'slot-bridge': Telegram/Discord/Matrix mirror of a slot say).
 * NOT gated by design: email, webhook, twilio-sms (deliberate sends to third parties and contacts), pagerduty and
 * opsgenie (paging is an escalation channel), inbound-reply sendTelegram, and any caller passing bypassHold.
 */

const HOLD_CHANNELS = new Set(['telegram', 'discord', 'slack', 'msteams', 'mattermost', 'rocketchat', 'google-chat',
  'line', 'ntfy', 'pushover', 'gotify', 'slot-bridge']);
const DIGEST_MAX_LINES = 25;

function isCriticalSecurity({ severity, kind } = {}) {
  return String(severity || '').toLowerCase() === 'critical' && String(kind || '').toLowerCase() === 'security';
}

function normTitle(title, message) {
  const t = String(title == null || title === '' ? message || '' : title).replace(/\s+/g, ' ').trim().toLowerCase();
  return t.slice(0, 160) || '(untitled)';
}

function createPresenceHold({ getDb, presenceStore, now = () => new Date().toISOString() } = {}) {
  if (typeof getDb !== 'function') throw new Error('createPresenceHold: getDb required');
  const db = () => { const h = getDb(); if (!h) throw new Error('presenceHold: db not available'); return h; };
  const flushing = new Set();

  /** The org owner is sleeping or away (/sleep, /afk) or has the dnd flag set. */
  function isSleeping(orgId) {
    if (!orgId || !presenceStore) return false;
    const list = presenceStore.list({ orgId }).filter((p) => p.state === 'sleeping' || p.state === 'away' || p.dnd);
    return list.length > 0;
  }

  function decide({ orgId, channel, severity, kind } = {}) {
    if (channel && !HOLD_CHANNELS.has(String(channel).toLowerCase())) return { hold: false, reason: 'channel_not_gated' };
    if (!isSleeping(orgId)) return { hold: false, reason: 'not_sleeping' };
    if (isCriticalSecurity({ severity, kind })) return { hold: false, reason: 'critical_security_exception' };
    return { hold: true, reason: 'sleeping' };
  }

  function hold({ orgId, channel, recipient, title, message, priority, severity, kind, source, extra } = {}) {
    const t = now();
    const key = normTitle(title, message);
    const rec = String(recipient == null ? '' : recipient);
    const ch = String(channel).toLowerCase();
    const upd = db().prepare(`UPDATE presence_held_notifications SET count = count + 1, last_at = ?, message = ?, extra = COALESCE(?, extra)
      WHERE org_id = ? AND channel = ? AND recipient = ? AND title = ? AND status = 'held'`)
      .run(t, message == null ? null : String(message).slice(0, 4000), extra ? JSON.stringify(extra) : null, orgId, ch, rec, key);
    if (upd.changes) return { held: true, deduped: true };
    const r = db().prepare(`INSERT INTO presence_held_notifications
      (org_id, channel, recipient, title, message, priority, severity, kind, source, extra, first_at, last_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(orgId, ch, rec, key, message == null ? null : String(message).slice(0, 4000), priority || null, severity || null,
        kind || null, source || null, extra ? JSON.stringify(extra) : null, t, t);
    return { held: true, deduped: false, id: Number(r.lastInsertRowid) };
  }

  /** Read-only view for GET /api/v1/presence/queue. */
  function queue({ orgId } = {}) {
    if (!orgId) return { sleeping: false, pending: 0, delivered: 0, collapsed: 0, items: [], by_channel: {} };
    const rows = db().prepare('SELECT * FROM presence_held_notifications WHERE org_id = ? ORDER BY id DESC LIMIT 500').all(orgId);
    const held = rows.filter((r) => r.status === 'held');
    const done = rows.filter((r) => r.status === 'delivered');
    const by = {};
    for (const r of held) by[r.channel] = (by[r.channel] || 0) + 1;
    const collapsed = rows.reduce((n, r) => n + Math.max(0, r.count - 1), 0);
    return {
      sleeping: isSleeping(orgId),
      pending: held.length,
      pending_events: held.reduce((n, r) => n + r.count, 0),
      delivered: done.length,
      collapsed,
      by_channel: by,
      items: held.map((r) => ({ id: r.id, channel: r.channel, recipient: r.recipient, title: r.title, count: r.count,
        priority: r.priority, severity: r.severity, kind: r.kind, source: r.source, first_at: r.first_at, last_at: r.last_at,
        digest_error: r.digest_error || null })),
    };
  }

  function digestText(rows) {
    const events = rows.reduce((n, r) => n + r.count, 0);
    const lines = rows.slice(0, DIGEST_MAX_LINES).map((r) => `- ${r.title}${r.count > 1 ? ` (x${r.count})` : ''}`);
    if (rows.length > DIGEST_MAX_LINES) lines.push(`- ...and ${rows.length - DIGEST_MAX_LINES} more (quox presence queue)`);
    return `Held while you were away: ${rows.length} item${rows.length === 1 ? '' : 's'} (${events} event${events === 1 ? '' : 's'}).\n${lines.join('\n')}`;
  }

  /**
   * Presence is back: ONE digest per (channel, recipient). `send` is async ({channel, recipient, title, message, priority, orgId, extra, rows}) -> {success}.
   * Rows are marked delivered only on success; a failed digest stays held (digest_error set) so nothing is lost.
   */
  async function flush({ orgId, send } = {}) {
    const out = { digests: [], delivered: 0, failed: 0 };
    if (!orgId || typeof send !== 'function' || flushing.has(orgId)) return out;
    flushing.add(orgId);
    try {
      const rows = db().prepare("SELECT * FROM presence_held_notifications WHERE org_id = ? AND status = 'held' ORDER BY id").all(orgId);
      const groups = new Map();
      for (const r of rows) {
        const k = `${r.channel}\u0000${r.recipient}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      }
      for (const g of groups.values()) {
        const first = g[0];
        let ok = false; let err = null;
        try {
          let extra = null; try { extra = first.extra ? JSON.parse(first.extra) : null; } catch { extra = null; }
          const res = await send({ channel: first.channel, recipient: first.recipient, title: 'Held while you were away',
            message: digestText(g), priority: 'normal', orgId, extra, rows: g });
          ok = !!res && res.success !== false;
          if (!ok) err = String((res && res.error) || 'digest send failed');
        } catch (e) { err = e.message; }
        const ids = g.map((r) => r.id);
        const ph = ids.map(() => '?').join(',');
        if (ok) {
          db().prepare(`UPDATE presence_held_notifications SET status = 'delivered', delivered_at = ?, digest_error = NULL WHERE id IN (${ph})`).run(now(), ...ids);
          out.delivered += ids.length;
        } else {
          db().prepare(`UPDATE presence_held_notifications SET digest_error = ? WHERE id IN (${ph})`).run(String(err).slice(0, 300), ...ids);
          out.failed += ids.length;
        }
        out.digests.push({ channel: first.channel, recipient: first.recipient, items: ids.length, ok, ...(ok ? {} : { error: err }) });
      }
    } finally { flushing.delete(orgId); }
    return out;
  }

  return { isSleeping, decide, hold, queue, flush, digestText };
}

/** notificationService gate: input -> null (send) or the held result object. */
function createGate(hold) {
  return function gate(input) {
    if (!input || input.bypassHold || input.hold === false) return null;
    const d = hold.decide({ orgId: input.orgId, channel: input.channel, severity: input.severity, kind: input.kind });
    if (!d.hold) return null;
    const r = hold.hold({ orgId: input.orgId, channel: input.channel, recipient: input.recipient, title: input.title,
      message: input.message, priority: input.priority, severity: input.severity, kind: input.kind, source: input.source });
    return { success: true, held: true, queued: true, deduped: !!r.deduped, channel: input.channel, message: 'held while the owner is sleeping; delivered as one digest when they are back' };
  };
}

let defaultHold = null;
module.exports = { createPresenceHold, createGate, HOLD_CHANNELS, isCriticalSecurity, setDefaultHold: (h) => { defaultHold = h; }, getDefaultHold: () => defaultHold };
