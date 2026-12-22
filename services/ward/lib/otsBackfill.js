/**
 * TRUST-LAYER-PQC: OpenTimestamps anchors over existing WARD evidence.
 *
 * listOtsAnchors(): per chain, the latest tip and whether it holds an OTS proof (never the proof bytes).
 *
 * runOtsAnchorBackfill(): a ONE-OFF, operator-run pass (admin route, never a scheduler). For every chain whose
 * LATEST tip has no OTS proof yet, submit that tip's tip_chain_hash to the calendars and store the proof. The
 * latest tip's tip_chain_hash commits to the chain's whole history, so one proof per chain covers every earlier
 * entry; older tips are never submitted. Idempotent (a chain whose latest tip already holds a proof is skipped),
 * sequential with a small delay between submissions, and a failure is counted apart from a skip with its reason.
 */

import { getDb, updateTipOts } from './store.js';

const DEFAULT_DELAY_MS = 1000;
const errText = (e) => String((e && e.message) || e || 'unknown error').slice(0, 500);
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LATEST = 'SELECT tip_id, chain_id, tip_seq, tip_chain_hash, created_at, ots IS NOT NULL AS has_ots FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT 1';

// quox#2106: a tip's sinks run fire-and-forget right after it is created, so for a few seconds the newest tip has
// no OTS proof yet. Within this window it reads as 'publishing', never 'unanchored'. Calendars time out at 10 s
// each, so two minutes is generous; past it a missing proof is a real gap (backfill or a calendar outage).
export const OTS_PUBLISHING_WINDOW_S = 120;
const LATEST_ANCHORED = 'SELECT tip_id, tip_seq, created_at FROM ward_tips WHERE chain_id = ? AND ots IS NOT NULL ORDER BY tip_seq DESC LIMIT 1';

function anchorState(tip, nowMs) {
  if (!tip) return 'unanchored';
  if (tip.has_ots) return 'anchored';
  const t = Date.parse(tip.created_at);
  if (Number.isFinite(t) && nowMs - t >= 0 && nowMs - t <= OTS_PUBLISHING_WINDOW_S * 1000) return 'publishing';
  return 'unanchored';
}

function latestTips(chainFilter) {
  const db = getDb();
  const chains = db.prepare('SELECT chain_id FROM ward_chains ORDER BY chain_id').all()
    .map((r) => r.chain_id)
    .filter((c) => (typeof chainFilter === 'function' ? chainFilter(c) : true));
  const latest = db.prepare(LATEST);
  return chains.map((chain_id) => ({ chain_id, tip: latest.get(chain_id) || null }));
}

/**
 * @param {{ chainFilter?: (chainId: string) => boolean }} [opts]
 * @returns {{ chains: Array<{chain_id, tip_id, tip_seq, tip_chain_hash, created_at, has_ots, state, latest_anchored}>, totals: {chains, with_ots, without_ots, no_tip, publishing} }}
 *   has_ots: the NEWEST tip holds a proof. state: 'anchored' | 'publishing' (newest tip under OTS_PUBLISHING_WINDOW_S
 *   old, its sinks still running) | 'unanchored'. latest_anchored: the newest tip that holds a proof, or null.
 */
export function listOtsAnchors({ chainFilter, now = Date.now() } = {}) {
  const rows = [];
  let withOts = 0; let withoutOts = 0; let noTip = 0; let publishing = 0;
  const anchoredStmt = getDb().prepare(LATEST_ANCHORED);
  for (const { chain_id, tip } of latestTips(chainFilter)) {
    if (!tip) {
      noTip++;
      rows.push({ chain_id, tip_id: null, tip_seq: null, tip_chain_hash: null, created_at: null, has_ots: false, state: 'unanchored', latest_anchored: null });
      continue;
    }
    const has = !!tip.has_ots;
    if (has) withOts++; else withoutOts++;
    const state = anchorState(tip, now);
    if (state === 'publishing') publishing++;
    const a = anchoredStmt.get(chain_id);
    const latest_anchored = a ? { tip_id: a.tip_id, tip_seq: a.tip_seq, created_at: a.created_at } : null;
    rows.push({ chain_id, tip_id: tip.tip_id, tip_seq: tip.tip_seq, tip_chain_hash: tip.tip_chain_hash, created_at: tip.created_at, has_ots: has, state, latest_anchored });
  }
  return { chains: rows, totals: { chains: rows.length, with_ots: withOts, without_ots: withoutOts + noTip, no_tip: noTip, publishing } };
}

/**
 * One-off backfill. Never throws for a single chain: each failure is counted and named.
 *
 * @param {object} opts
 * @param {(tip: object) => Promise<{success: boolean, ots_base64?: string, error?: string}>} opts.publish - the ots sink publish
 * @param {number} [opts.delayMs] - pause between calendar submissions (default 1000)
 * @param {(ms: number) => Promise<void>} [opts.sleep] - test seam
 * @param {(chainId: string) => boolean} [opts.chainFilter] - the caller's chain scope
 * @returns {Promise<{chains: number, stamped: number, skipped: number, failed: number, errors: Array<{chain_id, tip_id, error}>}>}
 */
export async function runOtsAnchorBackfill({ publish, delayMs = DEFAULT_DELAY_MS, sleep = realSleep, chainFilter } = {}) {
  if (typeof publish !== 'function') throw new Error('runOtsAnchorBackfill needs a publish function');
  const targets = latestTips(chainFilter);
  const out = { chains: targets.length, stamped: 0, skipped: 0, failed: 0, errors: [] };
  let submitted = 0;
  for (const { chain_id, tip } of targets) {
    if (!tip || tip.has_ots) { out.skipped++; continue; }
    if (submitted > 0 && delayMs > 0) await sleep(delayMs);
    submitted++;
    let r;
    try {
      r = await publish({ tip_id: tip.tip_id, chain_id, tip_seq: tip.tip_seq, tip_chain_hash: tip.tip_chain_hash });
    } catch (err) {
      r = { success: false, error: errText(err) };
    }
    if (!r || !r.success || !r.ots_base64) {
      out.failed++;
      out.errors.push({ chain_id, tip_id: tip.tip_id, error: (r && r.error) || 'no OpenTimestamps proof returned' });
      continue;
    }
    try {
      updateTipOts(tip.tip_id, r.ots_base64);
      out.stamped++;
    } catch (err) {
      out.failed++;
      out.errors.push({ chain_id, tip_id: tip.tip_id, error: `store failed: ${errText(err)}` });
    }
  }
  return out;
}
