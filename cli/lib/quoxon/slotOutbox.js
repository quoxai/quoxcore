/**
 * SLOT-OUTBOX: a /say or @slot message that could not be sent because QuoxCORE did not answer (fetch failed,
 * ECONNREFUSED, socket error, timeout, 5xx) is kept on disk and sent when it answers again, never lost.
 * Local only (~/.quox/slot-outbox.json, mode 0600, per OS user; each entry also carries the profile it was typed in,
 * and a window only ever sends its own profile's entries, so a message never changes org).
 *
 * Never for a 4xx (auth, permission, no such slot): that is the user's to fix, so the text stays in the prompt.
 *
 * ONE-SEND RULE (the slot-say endpoint has no idempotency key, so the client must be conservative):
 *   1. An entry is flipped to `sending` and persisted BEFORE the request goes out.
 *   2. Success removes it (it is never sent again).
 *   3. A clean failure (the server did not answer) puts it back to `queued`.
 *   4. An entry still `sending` when the file is next read by a process that is not flushing is `unsure`: the window
 *      died mid-request, so the message may have been delivered. `unsure` entries are never auto-sent; /outbox shows
 *      them and `/outbox send` (explicit) is the only thing that will try them.
 *   Residual risk, stated: a timeout where the server did receive the message but the reply was lost can duplicate it
 *   once on flush. Duplicate over lost is the chosen side for a message the owner typed and saw fail.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export const OUTBOX_CAP = 50;
export const defaultOutboxPath = (home = homedir()) => join(home, '.quox', 'slot-outbox.json');

/** A send result worth queueing: no HTTP status (fetch failed, refused, socket, timeout) or a 5xx. Never a 4xx, ambiguity, or a licence refusal. */
export function isConnectivityFailure(r) {
  if (!r || r.ok || r.ambiguous || r.unlicensed) return false;
  if (r.status == null) return true;
  return Number(r.status) >= 500;
}

export function slotOutbox(path = defaultOutboxPath(), { now = () => Date.now() } = {}) {
  const read = () => {
    try { const d = JSON.parse(readFileSync(path, 'utf8')); return Array.isArray(d?.items) ? d : { items: [] }; }
    catch { return { items: [] }; }
  };
  const write = (d) => {
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
      renameSync(tmp, path);
      return true;
    } catch { return false; }
  };
  let flushing = false; // this process is mid-flush: its own `sending` entry is live, not crashed
  const settle = (d) => { // a `sending` entry nobody in this process is sending is a crashed send; persist that verdict
    if (flushing) return d;
    let changed = false;
    for (const it of d.items) if (it.status === 'sending') { it.status = 'unsure'; changed = true; }
    if (changed) write(d);
    return d;
  };
  const mine = (it, profile) => profile == null || it.profile == null || it.profile === profile;
  return {
    /** Entries in send order (oldest first), optionally only this profile's. */
    list: ({ profile = null } = {}) => settle(read()).items.filter(i => mine(i, profile)),
    /** -> { ok:true, item, count } | { ok:false, full:true, count }. The cap is on entries not yet sent. */
    enqueue({ slot, text, profile = null }) {
      const d = settle(read());
      if (d.items.length >= OUTBOX_CAP) return { ok: false, full: true, count: d.items.length };
      const item = { id: `ob_${now().toString(36)}_${randomBytes(3).toString('hex')}`, slot, text: String(text), profile, created_at: new Date(now()).toISOString(), status: 'queued', tries: 0 };
      d.items.push(item);
      if (!write(d)) return { ok: false, unsaved: true, count: d.items.length };
      return { ok: true, item, count: d.items.filter(i => mine(i, profile)).length };
    },
    /** Remove the Nth entry (1-based, as /outbox lists this profile's). -> the dropped item, or null. */
    drop(n, { profile = null } = {}) {
      const d = settle(read());
      const visible = d.items.filter(i => mine(i, profile));
      const it = visible[Number(n) - 1];
      if (!it) return null;
      d.items = d.items.filter(i => i.id !== it.id);
      write(d);
      return it;
    },
    /**
     * Send what is queued, in order, once. send(item) -> { ok:true } | { ok:false, retryable }. A retryable failure stops
     * the flush (the server is still down; order is kept). A non-retryable one marks that entry `failed` and moves on.
     * `includeUnsure` (explicit /outbox send only) also tries entries that may already have been delivered.
     * -> { sent:[items], failed:[items {error}], pending:n, busy? }.
     */
    async flush(send, { profile = null, includeUnsure = false } = {}) {
      if (flushing) return { sent: [], failed: [], pending: 0, busy: true };
      flushing = true;
      const sent = []; const failed = [];
      try {
        const ids = settle(read()).items.filter(i => mine(i, profile) && (i.status === 'queued' || (includeUnsure && i.status === 'unsure'))).map(i => i.id);
        for (const id of ids) {
          const d = read();
          const it = d.items.find(i => i.id === id);
          if (!it || !(it.status === 'queued' || it.status === 'unsure')) continue; // dropped or sent meanwhile
          it.status = 'sending'; it.tries = (it.tries || 0) + 1; write(d); // persisted BEFORE the request
          let r;
          try { r = await send(it); } catch (e) { r = { ok: false, retryable: true, error: e?.message }; }
          const after = read();
          const cur = after.items.find(i => i.id === id);
          if (r?.ok) { after.items = after.items.filter(i => i.id !== id); write(after); sent.push(it); continue; }
          if (cur) { cur.status = r?.retryable === false ? 'failed' : 'queued'; if (r?.error) cur.error = String(r.error); write(after); }
          if (r?.retryable === false) { failed.push({ ...it, error: r.error || 'refused' }); continue; }
          break; // still not answering: keep the rest, in order, for the next recovery
        }
      } finally { flushing = false; }
      return { sent, failed, pending: settle(read()).items.filter(i => mine(i, profile) && i.status === 'queued').length };
    },
  };
}

export const queuedLine = (slot, count) => `⏸ queued for ${slot}: will send when QuoxCORE answers (${count} queued) · /outbox`;
export const sentLine = (slot) => `✔ sent queued message to ${slot}`;
export const fullLine = (cap = OUTBOX_CAP) => `Outbox is full (${cap} queued). Not queued: your text is back in the prompt. /outbox shows them, /outbox drop N removes one, /outbox send retries now.`;
