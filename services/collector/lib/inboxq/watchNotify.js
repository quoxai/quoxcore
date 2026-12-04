/**
 * InboxQ Watch alert routing. When an awaited-mail watch hits, deliver the alert
 * to each channel the watch names (HITL by default). Every channel is isolated:
 * a failure in one never blocks the others and nothing here ever throws, so a
 * broken channel can never break mail sync.
 *
 * Owner destinations: telegram, discord and sms need a recipient. None is
 * resolved here; pass deps.recipients = { telegram, discord, sms, call } or let
 * the notification driver resolve its own default. When the driver cannot, the
 * channel reports { ok: false, reason: 'unconfigured' }.
 */

function clip(v, n = 160) { return v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, n); }

function buildBody(msg) {
  // AQ-9E phase 12: a waiting-on-reply alert is about mail the person SENT.
  if (msg && msg.kind === 'waiting') {
    return `No reply yet to "${clip(msg.subject, 160) || '(no subject)'}", which you sent to ${clip(msg.toText, 160) || 'someone'} ${Number(msg.daysWaiting) || 0} day(s) ago.`;
  }
  const name = clip(msg.fromName, 80);
  const addr = clip(msg.fromAddr, 120);
  const from = name && addr ? `${name} <${addr}>` : (addr || name || 'unknown sender');
  return `From ${from}, subject "${clip(msg.subject, 160) || '(no subject)'}", zone ${msg.zone || 'unknown'}.`;
}

async function dispatchWatchAlert(orgId, watch, msg, deps = {}) {
  const title = `InboxQ: ${watch.label}`;
  const body = buildBody(msg || {});
  const channels = Array.isArray(watch.notify) && watch.notify.length ? watch.notify : ['hitl'];
  const recipients = deps.recipients || {};
  const results = [];

  for (const channel of channels) {
    try {
      if (channel === 'hitl') {
        const mint = deps.mintInboxItem || require('../inboxMint.js').mintInboxItem;
        // AQ-1C: with an audience (the mailbox's owner/readers the sync worker resolved), one
        // item is minted per person, ASSIGNED to them, never org-wide.
        const audience = Array.isArray(deps.audience) ? deps.audience : [null];
        let failure = null;
        for (const assigneeUserId of audience) {
          const res = await mint({
            orgId, title, bodyMd: body, kind: 'info', priority: 'normal',
            // One item per message: auth dedupes title+kind for 30 min, and every alert of a watch shares its title.
            payload: { source: 'inboxq.watch', watchId: watch.id, messageId: msg.id, from: msg.fromAddr, subject: msg.subject, dedupe_key: `inboxq.watch:${watch.id}:${msg.id}` },
            ...(assigneeUserId ? { assigneeUserId } : {}),
          });
          if (!(res && res.ok) && !failure) failure = (res && res.error) || 'mint_failed';
          // Folded into an existing item: this alert did not reach anyone as its own item, so it is not delivered.
          else if (res && res.ok && res.deduplicated && !failure) failure = 'deduplicated';
        }
        results.push(failure ? { channel, ok: false, reason: failure } : { channel, ok: true });
      } else if (channel === 'lucid') {
        const emit = deps.emit || require('../lucid/emit.js').emit;
        // AQ-1C: the LUCID journal is org-wide, so this channel carries no sender, no subject and
        // no watch label (a person's words): only that a watch fired, and its ids.
        const ev = emit({
          org_id: orgId, ledger: 'social', subject: `email:${msg.id}`, kind: 'ask', source: { feed: 'inboxq' },
          state: { status: 'new', priority: 'watched', watched: true, watch_id: watch.id },
          summary: msg && msg.kind === 'waiting' ? 'An InboxQ watch found sent mail with no reply' : 'An InboxQ watch fired on a new email', salience: { needs: 'owner', gates: [] },
        });
        // emit() returns null when the journal is not ready, so that is a degraded delivery.
        results.push(ev === null ? { channel, ok: false, reason: 'degraded' } : { channel, ok: true });
      } else if (channel === 'discord') {
        // AQ-1C (VULCAN 1c review): a Discord webhook posts into a shared channel, and the
        // driver prefers the ORG-level webhook credential over the recipient. So a watch alert
        // goes only to the watch owner's OWN webhook, passed as the explicit credential (the
        // org credential is then never resolved), and carries ids only: no sender, no subject,
        // no watch label. No target of their own = not sent.
        if (!recipients.discord) {
          results.push({ channel, ok: false, reason: 'unconfigured' });
        } else {
          const send = deps.sendNotification || require('../notificationService.js').sendNotification;
          const res = await send({
            channel, recipient: recipients.discord, credentials: { webhook: recipients.discord }, orgId,
            title: 'InboxQ watch alert',
            message: `A watch fired on a new email (watch ${watch.id}, message ${msg.id}). Open InboxQ to read it.`,
          });
          const ok = !(res && (res.ok === false || res.success === false || res.error));
          results.push(ok ? { channel, ok: true } : { channel, ok: false, reason: 'unconfigured' });
        }
      } else if (channel === 'telegram' || channel === 'sms') {
        const send = deps.sendNotification || require('../notificationService.js').sendNotification;
        // VULCAN 1c re-review: like Discord, an external chat or text carries ids only (no
        // sender, subject or watch label); the person reads the mail in InboxQ.
        const res = await send({
          channel: channel === 'sms' ? 'twilio-sms' : 'telegram', recipient: recipients[channel], orgId,
          title: 'InboxQ watch alert',
          message: `A watch fired on a new email (watch ${watch.id}, message ${msg.id}). Open InboxQ to read it.`,
        });
        const ok = !(res && (res.ok === false || res.success === false || res.error));
        results.push(ok ? { channel, ok: true } : { channel, ok: false, reason: 'unconfigured' });
      } else if (channel === 'call') {
        const place = deps.placeOutboundCall || require('../telephony/callProviders.js').placeOutboundCall;
        if (!recipients.call) {
          results.push({ channel, ok: false, reason: 'unconfigured' });
        } else {
          const res = await place({ channel: 'twilio', recipient: recipients.call, message: `${title}. ${body}` });
          const st = res && res.status;
          results.push(st && /^(ok|placed|queued|initiated|ringing|started)$/i.test(st) ? { channel, ok: true } : { channel, ok: false, reason: st || 'unconfigured' });
        }
      } else {
        results.push({ channel, ok: false, reason: 'unknown_channel' });
      }
    } catch (err) {
      results.push({ channel, ok: false, reason: 'unconfigured', error: err && err.message });
    }
  }
  return results;
}

module.exports = { dispatchWatchAlert, buildBody };
