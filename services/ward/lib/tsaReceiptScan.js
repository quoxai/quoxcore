/**
 * FND_01M98N2X2H33XYVWVTVG0SDXSK (live 2026-12-07): until the tsa sink judged its reply, a TSA answer that was
 * not a timestamp (FreeTSA's PKIStatus 2 "Error during serial number generation.") was stored in ward_tips.tsr
 * with a tsa: sink_ref, so the tip-publish backfill (tipPublish.js) counts that tip as anchored and never
 * retries it.
 *
 * scanStoredTsaReceipts() is READ ONLY: per chain, how many tips hold a stored reply that does NOT anchor the
 * tip (does not parse as a granted token, or its imprint is not the tip_chain_hash), why, and since when
 * (first/last tip_seq and created_at), plus how many of them sit inside the backfill window. Bounded: the newest
 * `limitPerChain` tips of each chain through idx_ward_tips_chain, at most MAX_TIPS_TOTAL tips per call, the caller's
 * chain scope applied before the chain cap; scan_complete says whether a chain's walk reached its first tip and
 * truncated says whether a cap cut the scan. It never writes.
 */

import { inspectTimestampReceipt } from './tsrVerify.js';
import { TIP_PUBLISH_BACKFILL } from './tipPublish.js';

export const TSA_RECEIPT_SCAN = Object.freeze({
  DEFAULT_LIMIT_PER_CHAIN: 2000,
  MAX_LIMIT_PER_CHAIN: 20000,
  MAX_CHAINS: 200,
  MAX_TIPS_TOTAL: 20000, // tips read per call across every chain (collector-freeze lesson: bound main-thread work)
});

/** One line naming why a stored reply is not an anchor (PKIStatus, statusString, failInfo, or the imprint). */
export function describeReceiptProblem(insp) {
  const st = insp && insp.status;
  if (st && st.status !== null && st.status !== 0 && st.status !== 1) {
    const parts = [`PKIStatus ${st.status} (${st.status_name})`];
    if (st.status_string && st.status_string.length) parts.push(`statusString ${JSON.stringify(st.status_string.join(' '))}`);
    if (st.fail_info && st.fail_info.length) parts.push(`failInfo ${st.fail_info.join(',')}`);
    return parts.join('; ');
  }
  if (insp && insp.checks && insp.checks.parses && !insp.checks.imprint_matches) return 'token imprint is not the tip_chain_hash';
  const e = ((insp && insp.errors) || []).find((x) => x.startsWith('parses')) || 'does not parse';
  return String(e).slice(0, 200);
}

/** A limit query value: a whole number of 1 or more (clamped to the max), else null (the caller answers 400). */
export function parseScanLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return TSA_RECEIPT_SCAN.DEFAULT_LIMIT_PER_CHAIN;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s) || parseInt(s, 10) < 1) return null;
  return Math.min(parseInt(s, 10), TSA_RECEIPT_SCAN.MAX_LIMIT_PER_CHAIN);
}

/**
 * @returns {{chains:Array, totals:object, limit_per_chain:number, window_start:string, truncated:boolean, max_tips_total:number}}
 *   truncated = the chain cap or the per-call tip budget cut the scan (some visible tips were not read).
 */
export function scanStoredTsaReceipts({ db, chainFilter, limitPerChain = TSA_RECEIPT_SCAN.DEFAULT_LIMIT_PER_CHAIN, now = Date.now(), windowMs = TIP_PUBLISH_BACKFILL.WINDOW_MS, maxTipsTotal = TSA_RECEIPT_SCAN.MAX_TIPS_TOTAL } = {}) {
  const limit = Math.min(Math.max(1, Number(limitPerChain) || TSA_RECEIPT_SCAN.DEFAULT_LIMIT_PER_CHAIN), TSA_RECEIPT_SCAN.MAX_LIMIT_PER_CHAIN);
  const tipBudget = Math.min(Math.max(1, Number(maxTipsTotal) || TSA_RECEIPT_SCAN.MAX_TIPS_TOTAL), TSA_RECEIPT_SCAN.MAX_TIPS_TOTAL);
  const windowStart = new Date(now - windowMs).toISOString();
  // The caller's scope FIRST, then the chain cap, so another org's chains can never crowd out the caller's own.
  const visible = db.prepare('SELECT chain_id FROM ward_chains ORDER BY chain_id').all()
    .map((r) => r.chain_id)
    .filter((c) => (typeof chainFilter === 'function' ? chainFilter(c) : true));
  let truncated = visible.length > TSA_RECEIPT_SCAN.MAX_CHAINS;
  const chainIds = visible.slice(0, TSA_RECEIPT_SCAN.MAX_CHAINS);
  let tipsLeft = tipBudget;
  const rows = db.prepare('SELECT tip_seq, tip_chain_hash, created_at, tsr FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT ?');
  const totals = { chains: 0, scanned: 0, with_reply: 0, not_anchoring: 0, in_window: 0, first: null, last: null };
  const chains = [];
  for (const chain_id of chainIds) {
    if (tipsLeft <= 0) { truncated = true; break; }
    const want = Math.min(limit, tipsLeft);
    const tips = rows.all(chain_id, want);
    tipsLeft -= tips.length;
    if (want < limit && tips.length === want) truncated = true;
    const c = { chain_id, scanned: tips.length, scan_complete: tips.length < want, with_reply: 0, not_anchoring: 0, in_window: 0, first: null, last: null, reasons: {} };
    for (const t of tips) {
      if (!t.tsr) continue;
      c.with_reply++;
      const insp = inspectTimestampReceipt({ tsrBase64OrDer: t.tsr, expectedHashHex: t.tip_chain_hash || '', hashAlgorithm: 'sha256' });
      if (insp.anchors) continue;
      const problem = describeReceiptProblem(insp);
      c.not_anchoring++;
      if (t.created_at >= windowStart) c.in_window++;
      c.reasons[problem] = (c.reasons[problem] || 0) + 1;
      const at = { tip_seq: t.tip_seq, created_at: t.created_at };
      if (!c.last) c.last = at; // tips arrive newest first
      c.first = at;
    }
    totals.chains++;
    totals.scanned += c.scanned; totals.with_reply += c.with_reply; totals.not_anchoring += c.not_anchoring; totals.in_window += c.in_window;
    if (c.first && (!totals.first || c.first.created_at < totals.first.created_at)) totals.first = { chain_id, ...c.first };
    if (c.last && (!totals.last || c.last.created_at > totals.last.created_at)) totals.last = { chain_id, ...c.last };
    if (c.with_reply > 0) chains.push(c);
  }
  return { chains, totals, limit_per_chain: limit, window_start: windowStart, truncated, max_tips_total: tipBudget };
}
