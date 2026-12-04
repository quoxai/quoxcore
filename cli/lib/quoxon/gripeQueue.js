/**
 * GRIPE-QUEUE: a gripe that could not be filed because Quox did not answer (timeout, network, 5xx) is kept on disk and
 * retried, never lost. Local only (~/.quox/gripe-queue.json, mode 0600). Each entry carries an idempotency key
 * (sha256 of the normalised text + the UTC day) that rides on the filing request, so the collector can return the
 * issue it already made when a request that timed out had in fact succeeded.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { redactSecrets } from './secretShape.js';

export const RETRY_MIN_MS = 2 * 60 * 1000;
export const GIVE_UP_MS = 24 * 60 * 60 * 1000;
export const RECENT_FILED_CAP = 20;
export const defaultQueuePath = (home = homedir()) => join(home, '.quox', 'gripe-queue.json');

const normalise = (t) => String(t || '').trim().replace(/\s+/g, ' ').toLowerCase();
/** sha256(normalised text + UTC day) -> hex. The same gripe retyped the same day maps to one key. */
export function gripeKey(text, now = Date.now()) {
  return createHash('sha256').update(`${normalise(text)}|${new Date(now).toISOString().slice(0, 10)}`).digest('hex');
}

/** A failure worth queueing: no HTTP status (timeout, network, refused) or a 5xx. 4xx is the user's to fix. */
export function isRetryable(err) {
  const s = err?.status;
  if (s == null) return true;
  return Number(s) >= 500;
}

export function gripeQueue(path = defaultQueuePath(), { now = () => Date.now() } = {}) {
  const read = () => {
    try { const d = JSON.parse(readFileSync(path, 'utf8')); return Array.isArray(d?.items) ? d : { items: [], lastTry: 0 }; }
    catch { return { items: [], lastTry: 0 }; }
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
  const trim = (d) => { // keep every open item, and only the most recent filed/expired ones
    const open = d.items.filter(i => i.status === 'queued');
    const done = d.items.filter(i => i.status !== 'queued').slice(-RECENT_FILED_CAP);
    d.items = [...done, ...open];
    return d;
  };
  return {
    key: (text) => gripeKey(text, now()),
    list: () => read().items,
    /** Add (or find) the queued entry for this gripe. -> the entry. */
    enqueue({ text, repo = null, key }) {
      const d = read();
      const k = key || gripeKey(text, now());
      let it = d.items.find(i => i.key === k);
      if (!it) { it = { key: k, text: redactSecrets(String(text)), repo, created_at: new Date(now()).toISOString(), status: 'queued', tries: 0 }; d.items.push(it); }
      else if (it.status === 'expired') { it.status = 'queued'; }
      write(trim(d));
      return it;
    },
    /** Record a successful filing (from the live path or a retry) so /gripes can show the link. */
    markFiled({ text, repo = null, key, url }) {
      const d = read();
      const k = key || gripeKey(text, now());
      let it = d.items.find(i => i.key === k);
      if (!it) { it = { key: k, text: redactSecrets(String(text)), repo, created_at: new Date(now()).toISOString(), tries: 0 }; d.items.push(it); }
      Object.assign(it, { status: 'filed', url, filed_at: new Date(now()).toISOString() });
      write(trim(d));
      return it;
    },
    /**
     * File what is queued, at most once per RETRY_MIN_MS across all callers, expiring entries older than 24 h.
     * file(item) -> { filed:true, url } | { filed:false, retryable }. -> { ran, filed:[items], expired:[items], pending:n }.
     */
    async retry(file, { force = false } = {}) {
      const d = read();
      const t = now();
      const expired = [];
      for (const it of d.items) if (it.status === 'queued' && t - Date.parse(it.created_at) > GIVE_UP_MS) { it.status = 'expired'; expired.push(it); }
      const open = d.items.filter(i => i.status === 'queued');
      if (expired.length) write(d);
      if (!open.length) return { ran: false, filed: [], expired, pending: 0 };
      if (!force && t - (d.lastTry || 0) < RETRY_MIN_MS) return { ran: false, filed: [], expired, pending: open.length };
      d.lastTry = t; write(d);
      const filed = [];
      for (const it of open) {
        let r;
        try { r = await file(it); } catch (e) { r = { filed: false, retryable: isRetryable(e) }; }
        it.tries = (it.tries || 0) + 1;
        if (r?.filed && r.url) { Object.assign(it, { status: 'filed', url: r.url, filed_at: new Date(now()).toISOString() }); filed.push(it); }
        else if (r && r.retryable === false) { it.status = 'failed'; it.error = r.error || 'refused'; }
        else break; // Quox still not answering: leave the rest for the next window
      }
      const fresh = read(); // another process may have enqueued meanwhile; merge by key
      for (const it of d.items) { const j = fresh.items.findIndex(x => x.key === it.key); if (j >= 0) fresh.items[j] = it; else fresh.items.push(it); }
      fresh.lastTry = d.lastTry;
      write(trim(fresh));
      return { ran: true, filed, expired, pending: fresh.items.filter(i => i.status === 'queued').length };
    },
  };
}

export const SAVED_LINE = "Saved; I'll file it when Quox answers again (/gripes shows the queue)";

/**
 * Run one live filing. run(key) -> { response, url, superseded, notes } (throws when Quox does not answer).
 * A timeout, network or 5xx failure queues the gripe instead of losing it. -> { ok:true, ... } | { ok:false, queued, message }.
 */
export async function fileOrQueue({ text, repo = null, queue, run, queueable = true }) {
  const key = queue.key(text);
  try {
    const r = await run(key);
    if (r?.url) queue.markFiled({ text, repo, key, url: r.url });
    return { ok: true, ...r };
  } catch (e) {
    const message = e?.status ? `HTTP ${e.status}: ${e.message}` : (e?.message || 'failed');
    if (!queueable || !isRetryable(e)) return { ok: false, message };
    queue.enqueue({ text, repo, key });
    return { ok: false, queued: true, message, saved: SAVED_LINE };
  }
}

/** The retry filer: straight to the governed proxy (no agent run), carrying the entry's key so a duplicate is impossible. */
export function makeRetryFiler({ fileDeterministically, client, orgId }) {
  return async (it) => {
    const r = await fileDeterministically({
      client, complaint: it.text, orgId: orgId || null, quiet: true, throwRetryable: true,
      options: { yes: true, ...(it.repo ? { repo: it.repo } : {}), idempotencyKey: it.key },
    });
    return r.filed ? { filed: true, url: r.url } : { filed: false, retryable: false, error: r.error };
  };
}
