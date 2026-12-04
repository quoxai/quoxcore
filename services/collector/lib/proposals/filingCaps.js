'use strict';

/**
 * filingCaps.js (quox#1841): durable per-turn and per-org-hour caps for chat tools that FILE proposals.
 *
 * A filing first CLAIMS a slot inside one IMMEDIATE transaction (count, then insert), so a check and its count can never
 * be split by an await or reset by a collector restart. The caller releases the claim when the filing turned out to be a
 * replay or was refused, so only NEW proposals use a slot. Rows older than the window are pruned on every claim.
 */

const HOUR_MS = 60 * 60 * 1000;

/**
 * Returns { ok: true, id } or { ok: false, reason: 'turn' | 'org' }.
 * opts: { tool, orgId, turnKey, now, turnCap, orgCapPerHour, turnWindowMs }
 */
function claim(db, { tool, orgId, turnKey, now, turnCap, orgCapPerHour, turnWindowMs = HOUR_MS }) {
  let out;
  db.transaction(() => {
    const oldest = now - Math.max(turnWindowMs, HOUR_MS);
    db.prepare('DELETE FROM proposal_filing_claims WHERE tool = ? AND created_at <= ?').run(tool, oldest);
    const inTurn = db.prepare('SELECT COUNT(*) AS n FROM proposal_filing_claims WHERE tool = ? AND turn_key = ? AND created_at > ?')
      .get(tool, turnKey, now - turnWindowMs).n;
    if (inTurn >= turnCap) { out = { ok: false, reason: 'turn' }; return; }
    const inHour = db.prepare('SELECT COUNT(*) AS n FROM proposal_filing_claims WHERE tool = ? AND org_id = ? AND created_at > ?')
      .get(tool, orgId, now - HOUR_MS).n;
    if (inHour >= orgCapPerHour) { out = { ok: false, reason: 'org' }; return; }
    const info = db.prepare('INSERT INTO proposal_filing_claims (tool, org_id, turn_key, created_at) VALUES (?, ?, ?, ?)').run(tool, orgId, turnKey, now);
    out = { ok: true, id: Number(info.lastInsertRowid) };
  }).immediate();
  return out;
}

/** Give a slot back (a replay, or a filing the store refused). Never throws. */
function release(db, id) {
  if (!id) return;
  try { db.prepare('DELETE FROM proposal_filing_claims WHERE id = ?').run(id); } catch { /* the hourly prune removes it */ }
}

/** Test helpers. */
function reset(db, tool) { db.prepare('DELETE FROM proposal_filing_claims WHERE tool = ?').run(tool); }
function turnKeyCount(db, tool) { return db.prepare('SELECT COUNT(DISTINCT turn_key) AS n FROM proposal_filing_claims WHERE tool = ?').get(tool).n; }

module.exports = { claim, release, reset, turnKeyCount, HOUR_MS };
