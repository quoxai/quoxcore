/**
 * Per-turn ledger of tool receipt envelope ids (EVIDENCE 2026-10-23).
 *
 * The Claude CLI turn path runs governed tools as `quox tool exec` calls into /api/v1/tools/execute, which writes the
 * receipt envelope. The streaming bridge that reports tool.finished to the TUI is a different code path, so the
 * envelope id never reached the client (hard-coded null) and /proof found "no tool call with an envelope id".
 * The route records each receipt here under the conversation id its turn credential carries (one CLI turn runs per conversation and agent at a time, see cliConversationLock); the bridge claims it by tool name.
 * In-memory, bounded and expiring: it is a hand-off, not a store (the AEE db is the record).
 */
function createTurnEnvelopeLedger({ maxEntries = 2000, ttlMs = 30 * 60 * 1000, now = () => Date.now() } = {}) {
  const q = new Map(); // `${turn}\u0000${tool}` -> [{ id, at }]
  let count = 0;
  const prune = () => {
    const cutoff = now() - ttlMs;
    for (const [k, arr] of q) {
      const keep = arr.filter((e) => e.at >= cutoff);
      count -= arr.length - keep.length;
      if (keep.length) q.set(k, keep); else q.delete(k);
    }
    while (count > maxEntries && q.size) { // oldest key first (Map keeps insertion order)
      const k = q.keys().next().value;
      count -= q.get(k).length;
      q.delete(k);
    }
  };
  return {
    record(turnId, tool, envelopeId) {
      if (!turnId || !tool || !envelopeId) return;
      const k = `${turnId}\u0000${tool}`;
      const arr = q.get(k) || [];
      arr.push({ id: String(envelopeId), at: now() });
      q.set(k, arr);
      count += 1;
      prune();
    },
    /** -> the oldest unclaimed envelope id for this turn and tool, or null. Each id is handed out once. */
    claim(turnId, tool) {
      const k = `${turnId}\u0000${tool}`;
      const arr = q.get(k);
      if (!arr || !arr.length) return null;
      const e = arr.shift();
      count -= 1;
      if (!arr.length) q.delete(k);
      return e.id;
    },
    size: () => count,
  };
}

const sharedLedger = createTurnEnvelopeLedger();

module.exports = { createTurnEnvelopeLedger, sharedLedger };
