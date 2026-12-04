'use strict';

/**
 * oculusInboxCapStore.js: QUOXIDENTITY AS-13 slice A (docs/OCULUS_AGENT_CONTRACT.md "Evidence and proof", VULCAN
 * ruling). The OCULUS create_inbox_item per-org rate cap and (subject, kind) dedupe, kept in the collector's aee SQLite
 * (migration 070, oculus_inbox_caps) so a collector restart does not reset them. lib/oculusGuard.js owns the rules
 * (limits, refusal words); this file only counts and records.
 *
 * reserve() is one IMMEDIATE transaction (dedupe check, rate count, insert), so two collector workers on the same db
 * cannot both pass the last slot. release() deletes a reservation whose inbox post failed (it never used the cap).
 * Same DI shape as the other collector stores: bound to a db handle, no module state.
 */

function createOculusInboxCapStore({ db } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new Error('createOculusInboxCapStore: a better-sqlite3 db is required');
  const prune = db.prepare('DELETE FROM oculus_inbox_caps WHERE org_id = ? AND at <= ?');
  const dupe = db.prepare('SELECT 1 FROM oculus_inbox_caps WHERE org_id = ? AND kind = ? AND subject = ? AND at > ? LIMIT 1');
  const count = db.prepare('SELECT COUNT(*) AS n FROM oculus_inbox_caps WHERE org_id = ? AND at > ?');
  const insert = db.prepare('INSERT INTO oculus_inbox_caps (org_id, kind, subject, at) VALUES (?, ?, ?, ?)');
  const del = db.prepare('DELETE FROM oculus_inbox_caps WHERE id = ? AND org_id = ?');

  const reserveTx = db.transaction(({ orgId, kind, subject, now, rateMax, rateWindowMs, dedupeWindowMs }) => {
    prune.run(orgId, now - Math.max(rateWindowMs, dedupeWindowMs));
    if (dupe.get(orgId, kind, subject, now - dedupeWindowMs)) return { ok: false, code: 'duplicate' };
    if (count.get(orgId, now - rateWindowMs).n >= rateMax) return { ok: false, code: 'rate_cap' };
    const info = insert.run(orgId, kind, subject, now);
    return { ok: true, reservation: { id: Number(info.lastInsertRowid), orgId } };
  });

  /** -> { ok: true, reservation } | { ok: false, code: 'duplicate' | 'rate_cap' }. Throws on a db failure. */
  function reserve(q) {
    return reserveTx.immediate(q);
  }
  /** Undo a reservation whose post failed. Never throws. */
  function release(reservation) {
    if (!reservation || reservation.id == null) return;
    try { del.run(reservation.id, reservation.orgId); } catch { /* the row ages out with the window */ }
  }
  return { reserve, release };
}

/** The in-memory store: used only until server.js configures the durable one (and by unit tests). */
function createMemoryInboxCapStore() {
  let rows = [];
  let seq = 0;
  function reserve({ orgId, kind, subject, now, rateMax, rateWindowMs, dedupeWindowMs }) {
    const keep = now - Math.max(rateWindowMs, dedupeWindowMs);
    rows = rows.filter((r) => r.orgId !== orgId || r.at > keep);
    if (rows.some((r) => r.orgId === orgId && r.kind === kind && r.subject === subject && r.at > now - dedupeWindowMs)) return { ok: false, code: 'duplicate' };
    if (rows.filter((r) => r.orgId === orgId && r.at > now - rateWindowMs).length >= rateMax) return { ok: false, code: 'rate_cap' };
    seq += 1;
    rows.push({ id: seq, orgId, kind, subject, at: now });
    return { ok: true, reservation: { id: seq, orgId } };
  }
  function release(reservation) {
    if (!reservation) return;
    rows = rows.filter((r) => r.id !== reservation.id);
  }
  return { reserve, release };
}

module.exports = { createOculusInboxCapStore, createMemoryInboxCapStore };
