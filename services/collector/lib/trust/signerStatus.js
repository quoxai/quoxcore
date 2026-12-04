'use strict';
/**
 * TRUST-LAYER P2: what `quox trust signer status` and the signer_boundary audit check report.
 *
 *   local mode   state not_configured: the collector signs with its own key file (unchanged); no probe.
 *   signer mode  probes quox-signer (health, sign log over the last 24h) and compares the log with WARD:
 *                every signed tip of the deployment chain in the window must have a `signed` ward-tip log line
 *                with the same digest (sha256 of the tip_chain_hash bytes). A signed tip with no such line is a
 *                FORGERY ALARM (a signature the signer did not make). Tips signed by a key other than the
 *                signer's ward-tip key are counted apart (other_key): in signer mode they should not exist.
 *
 * Window: the last 24h, starting no earlier than the oldest log line read (tips before the log began cannot be
 * judged). Bounded: at most MAX_TIPS newest tips through the (chain_id, tip_seq) index.
 */

const crypto = require('crypto');
const settings = require('./trustSettings.js');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_TIPS = 500;
const LOG_LIMIT = 1000;

const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const errText = (e) => String((e && (e.code || e.message)) || e || 'unknown').slice(0, 200);

function lastSignByPurpose(entries) {
  const out = {};
  for (const e of entries) if (e.result === 'signed' && e.purpose) out[e.purpose] = e.ts;
  return out;
}

function refusals(entries) {
  const byReason = {};
  let total = 0;
  for (const e of entries) {
    if (e.result === 'signed') continue;
    total += 1;
    const r = e.reason || e.result || 'unknown';
    byReason[r] = (byReason[r] || 0) + 1;
  }
  return { total, by_reason: byReason };
}

/** Compare signed tips with the signer's signed ward-tip lines. Pure. */
function logVsTips({ tips, entries, signerTipKeyId, windowFrom }) {
  const signedDigests = new Set(entries.filter((e) => e.result === 'signed' && e.purpose === 'ward-tip' && e.digest).map((e) => e.digest));
  const unlogged = [];
  let checked = 0; let matched = 0; let otherKey = 0; let unsigned = 0;
  for (const t of tips) {
    if (windowFrom && !(String(t.created_at) >= windowFrom)) continue;
    if (!t.sig) { unsigned += 1; continue; }
    if (signerTipKeyId && t.key_id !== signerTipKeyId) { otherKey += 1; continue; }
    checked += 1;
    if (signedDigests.has(sha256Hex(Buffer.from(String(t.tip_chain_hash), 'utf8')))) matched += 1;
    else unlogged.push({ tip_seq: t.tip_seq, key_id: t.key_id, created_at: t.created_at });
  }
  let state = 'consistent';
  if (unlogged.length) state = 'forgery_alarm';
  else if (checked === 0) state = 'no_tips';
  return { state, window_from: windowFrom || null, checked, matched, unlogged: unlogged.slice(0, 20), unlogged_total: unlogged.length, other_key: otherKey, unsigned };
}

/**
 * @param {object} deps
 *   resolver   configResolver (tests inject); client   createSignerClient(); getWard  async () => WARD service
 *   now        ms clock
 */
async function signerStatus({ resolver, client, getWard, now = () => Date.now() } = {}) {
  const mode = settings.signerMode({ resolver });
  const base = {
    setting: settings.DESIGN_NAMES.TRUST_SIGNER_MODE, key: settings.KEYS.SIGNER_MODE, mode: mode.value, source: mode.source,
    signer_url: client ? client.url : null, service_key_configured: !!(client && client.configured),
  };
  if (mode.value !== 'signer') {
    return {
      ...base, state: 'not_configured',
      detail: 'trust.signer_mode is local: the collector signs with its own key file, as before P2. The signer boundary is not in use.',
    };
  }
  const out = { ...base, state: 'unreachable', reachable: false, purposes: null, last_sign: {}, refusals_24h: null, consistency: null, tips: null };
  let health;
  try {
    health = await client.health();
  } catch (e) {
    return { ...out, error: errText(e), detail: `trust.signer_mode is signer but quox-signer does not answer at ${base.signer_url} (${errText(e)}). New tips, bundles and reports are left unsigned.` };
  }
  out.reachable = true;
  out.purposes = health && health.purposes ? health.purposes : null;
  out.reserved = health && Array.isArray(health.reserved) ? health.reserved : [];
  const signerTipKeyId = out.purposes && out.purposes['ward-tip'] ? out.purposes['ward-tip'].key_id : null;

  const since = new Date(now() - WINDOW_MS).toISOString();
  let entries;
  try {
    const r = await client.log({ since, limit: LOG_LIMIT });
    entries = Array.isArray(r && r.entries) ? r.entries : [];
  } catch (e) {
    return { ...out, state: 'log_unreadable', error: errText(e), detail: `quox-signer answers but its sign log cannot be read (${errText(e)}), so tips cannot be checked against it.` };
  }
  out.last_sign = lastSignByPurpose(entries);
  out.refusals_24h = refusals(entries);

  let ward = null;
  try { ward = getWard ? await getWard() : null; } catch { ward = null; }
  const chainId = ward && typeof ward.getHookChainId === 'function' ? ward.getHookChainId() : null;
  if (!ward || typeof ward.getDb !== 'function' || !chainId) {
    out.consistency = { state: 'unavailable', detail: 'WARD is not loaded in this collector' };
  } else {
    const tips = ward.getDb().prepare('SELECT tip_seq, tip_chain_hash, sig, key_id, created_at FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT ?').all(chainId, MAX_TIPS);
    const oldestLog = entries.length ? entries[0].ts : null;
    const windowFrom = oldestLog && oldestLog > since ? oldestLog : since;
    out.consistency = { chain_id: chainId, ...logVsTips({ tips, entries, signerTipKeyId, windowFrom }) };
    if (typeof ward.getSignerTipStats === 'function') { try { out.tips = ward.getSignerTipStats(); } catch { out.tips = null; } }
  }
  const tipReady = out.purposes && out.purposes['ward-tip'] && out.purposes['ward-tip'].state === 'ready';
  if (out.consistency.state === 'forgery_alarm') {
    out.state = 'forgery_alarm';
    out.detail = `${out.consistency.unlogged_total} signed tip(s) carry the signer's ward-tip key but have no signed line in its log: signatures the signer did not make.`;
  } else if (!tipReady) {
    out.state = 'degraded';
    out.detail = 'quox-signer answers but has no ready ward-tip key, so new tips are left unsigned.';
  } else {
    out.state = 'ok';
    out.detail = `quox-signer answers; ${out.consistency.state === 'consistent' ? `${out.consistency.matched} signed tip(s) in the window each match a signer log line` : `no signed tips to compare (${out.consistency.state})`}.`;
  }
  return out;
}

module.exports = { signerStatus, logVsTips, WINDOW_MS, MAX_TIPS };
