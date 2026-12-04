/**
 * packInstallOutcome.js: every pack install attempt reports its outcome.
 *
 * Live 2026-10-28: a background install logged "resolved; installing now" and then
 * nothing, so a failed install was invisible. This module owns the triad for that path:
 *  - failure accounting (counted per host, distinct from success),
 *  - back-off (a host whose install failed is not re-attempted or re-carded for hours),
 *  - retirement of noise (one incident per reason per host per day).
 * Never logs key material: only exit code and a bounded stderr/stdout tail.
 */
'use strict';

const { describeExecFailure } = require('./execFailureText.js');
const { mintInboxItem: defaultMintInboxItem } = require('./inboxMint.js');
const { sourceKey } = require('./packInstallApproval.js');

const FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1000;
const SUCCESS_REASONS = new Set(['first_install', 'updated', 'up_to_date']);

const _failuresByHost = new Map(); // hostId -> { count, lastReason }
const _incidentKeys = new Set();   // host|reason|day
const _backoffUntil = new Map();

function _resetOutcomeStateForTests() { _failuresByHost.clear(); _incidentKeys.clear(); _backoffUntil.clear(); }
function isInstallBackedOff(hostId, nowMs = Date.now()) { return nowMs < (_backoffUntil.get(hostId) || 0); }
function installFailureCount(hostId) { return (_failuresByHost.get(hostId) || { count: 0 }).count; }

// Turn a raw install result / thrown error into { code, plain, detail }.
function classifyInstallFailure(hostId, { result, error } = {}) {
  const raw = String(
    (result && (result.error || result.stderr)) || (error && (error.message || error)) || (result && result.reason) || 'unknown',
  );
  const exit = result && typeof result.exit_code === 'number' ? result.exit_code : (raw.match(/exit(?:ed)?(?: code)?:? (\d+)/i) || [])[1];
  const exitN = exit == null ? null : Number(exit);
  const detail = [raw, result && describeExecFailure(result)].filter(Boolean).join('; ').slice(0, 1800);
  const reason = result && result.reason;

  if (/profile/i.test(raw) && /(not verified|unverified|missing|no signed|not enabled)/i.test(raw)) {
    return { code: 'profile_unverified', detail, plain: `${hostId} has no dev capabilities enabled (profile not verified). Run quox dev enable ${hostId}, then sync again with quox dev skills sync ${hostId}.` };
  }
  if (exitN === 255 || /permission denied|connection refused|host key|publickey|ssh:/i.test(raw)) {
    return { code: 'ssh_refused', detail, plain: `SSH to the host was refused${exitN != null ? ` (exit ${exitN})` : ''}. Check the bastion's key on ${hostId}, then run quox dev skills sync ${hostId}.` };
  }
  if (reason === 'unverified_pack') {
    return { code: 'unverified_pack', detail, plain: `the pack signature could not be verified, so nothing was written to ${hostId}. Re-run quox dev skills sync ${hostId} once the pack verifies.` };
  }
  if (reason === 'refused_by_rights_policy') {
    return { code: 'rights_policy', detail, plain: `the org's skill distribution policy refused this pack for ${hostId}.` };
  }
  if (/approval|grant|403/i.test(raw)) {
    return { code: 'approval_refused', detail, plain: `the Bastion refused the install commands on ${hostId} (approval or grant not accepted). Approve the new card, then run quox dev skills sync ${hostId}.` };
  }
  return { code: reason || 'install_failed', detail, plain: `the install on ${hostId} failed: ${detail.slice(0, 400)}. Then run quox dev skills sync ${hostId} to retry.` };
}

/**
 * @returns {Promise<{ok:boolean, code?:string, plain?:string, incidentItemId?:string|null, incidentFiled?:boolean}>}
 */
async function reportInstallOutcome({
  hostId, orgId, pack, result, error, log = console.warn,
  mintInboxItem = defaultMintInboxItem, now = Date.now, approvalItemId = null, countFailure = true,
}) {
  const ok = !!(result && (result.installed === true || SUCCESS_REASONS.has(result.reason))) && !error;
  if (ok) {
    _failuresByHost.delete(hostId);
    _backoffUntil.delete(hostId);
    log('[DEV] pack install for %s: ok (v%s)', hostId, (result && result.version) || (pack && pack.version) || '?');
    return { ok: true };
  }
  const cls = classifyInstallFailure(hostId, { result, error });
  const prev = _failuresByHost.get(hostId) || { count: 0 };
  const count = prev.count + 1;
  _failuresByHost.set(hostId, { count, lastReason: cls.code });
  if (countFailure) _backoffUntil.set(hostId, now() + FAILURE_BACKOFF_MS);
  log('[DEV] pack install for %s: FAILED: %s [%s] (failure %d for this host)', hostId, cls.plain, cls.detail, count);

  const day = new Date(now()).toISOString().slice(0, 10);
  const key = `${hostId}|${cls.code}|${day}`;
  if (_incidentKeys.has(key)) return { ok: false, code: cls.code, plain: cls.plain, incidentFiled: false };
  _incidentKeys.add(key);
  if (!orgId) return { ok: false, code: cls.code, plain: cls.plain, incidentFiled: false };
  let incidentItemId = null;
  try {
    const mint = await mintInboxItem({
      orgId,
      title: `Pack install failed on ${hostId}`,
      bodyMd: `The pack could not be installed on ${hostId}: ${cls.plain}\n\nDetail: ${cls.detail}${approvalItemId ? `\n\nThis follows the approval card ${approvalItemId}; the approval ran, the install did not succeed.` : ''}`,
      kind: 'info',
      priority: 'high',
      payload: {
        kind: 'devsuite_pack_install_failed',
        source: pack ? sourceKey(hostId, pack) : `devsuite-pack-install:${hostId}`,
        hostId, reasonCode: cls.code, failures: count, approvalItemId,
      },
    });
    incidentItemId = (mint && mint.itemId) || null;
    if (!mint || !mint.ok) log('[DEV] pack install incident for %s could not be filed: %s', hostId, mint && mint.error);
  } catch (e) {
    log('[DEV] pack install incident for %s could not be filed: %s', hostId, e && e.message);
  }
  return { ok: false, code: cls.code, plain: cls.plain, incidentFiled: !!incidentItemId, incidentItemId };
}

module.exports = {
  reportInstallOutcome, classifyInstallFailure, isInstallBackedOff, installFailureCount,
  _resetOutcomeStateForTests, FAILURE_BACKOFF_MS,
};
