'use strict';

/**
 * SLOTS resilience (2026-11-20, owner: "these slots are fragile. Constantly fail > wake > resend").
 *
 * `quox slot say` retries across a collector restart. A retry whose first attempt DID land (the
 * response was lost to the restart) must not post twice, so the CLI generates one idempotency_key
 * per say and sends it on every attempt. This store remembers the first result per
 * (org, slot, author identity, key) for ttlMs and replays it.
 *
 * In memory on purpose: the window it covers is a lost response, so a key that outlives a collector
 * restart is not needed for the common case (the message row survives; the retry after a restart
 * would re-post only if the first response was lost AND the process restarted between the append
 * and the reply, which is the narrow residual). Bounded (maxEntries, oldest evicted first) and
 * time-limited, so it cannot grow without limit.
 *
 * begin() reserves the key synchronously ('pending') before any await in the handler, so two
 * concurrent attempts with the same key never both append; a pending reservation expires after
 * pendingTtlMs so a handler that died mid-request never wedges the key.
 */

const KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function normalizeIdempotencyKey(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string' || !KEY_RE.test(raw)) {
    return { ok: false, error: 'idempotency_key must be 1 to 128 characters of letters, digits, . _ : or -' };
  }
  return { ok: true, value: raw };
}

function createSayIdempotency({ ttlMs = 10 * 60 * 1000, pendingTtlMs = 60 * 1000, maxEntries = 5000, now = Date.now } = {}) {
  const entries = new Map(); // composite key -> { state: 'pending'|'done', at, response }

  const compose = ({ orgId, slotId, identity, key }) => JSON.stringify([String(orgId), String(slotId), String(identity || ''), key]);

  function live(entry, t) {
    if (!entry) return false;
    return entry.state === 'pending' ? t - entry.at < pendingTtlMs : t - entry.at < ttlMs;
  }

  function evict() {
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  }

  function begin({ orgId, slotId, identity, key }) {
    if (!key) return { state: 'new', token: null };
    const k = compose({ orgId, slotId, identity, key });
    const t = now();
    const existing = entries.get(k);
    if (live(existing, t)) {
      return existing.state === 'done' ? { state: 'replay', response: existing.response } : { state: 'pending' };
    }
    entries.delete(k);
    entries.set(k, { state: 'pending', at: t });
    evict();
    return { state: 'new', token: k };
  }

  function complete(token, response) {
    if (!token) return;
    entries.delete(token);
    entries.set(token, { state: 'done', at: now(), response });
    evict();
  }

  function abort(token) {
    if (!token) return;
    const e = entries.get(token);
    if (e && e.state === 'pending') entries.delete(token);
  }

  return { begin, complete, abort, size: () => entries.size };
}

module.exports = { createSayIdempotency, normalizeIdempotencyKey };
