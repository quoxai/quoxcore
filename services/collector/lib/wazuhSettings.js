'use strict';

/**
 * Wazuh org settings (WAZ-10, Quoxify dimension 18 SURFACED). The two knobs that used to be module constants:
 *
 *   WAZUH_DIGEST_INTERVAL_HOURS  how often the triage digest posts, and the window it covers (default 24)
 *   WAZUH_ALERT_LEVEL            the Wazuh rule level from which an incident pings the inbox at once (default 12)
 *   WAZUH_UNOWNED_ESCALATE_HOURS (WAZ P11 slice 2) hours an open, unowned, high or critical Wazuh-linked governance
 *                                incident waits before it is escalated once (default 4; 0 = off)
 *   WAZUH_MODEL_TRIAGE_ENABLED   (WAZ P12, owner card 01K84TMTENS3B8FA7MFQ3VXSJX a) optional model triage of high and
 *                                critical incidents (default off). ON only when a STORED org setting says 'true': the
 *                                settings PATCH is human-org-admin only, so an env default or an instance value never
 *                                switches it on
 *   WAZUH_MODEL_TRIAGE_COST_CEILING_USD_DAY  per-org daily spend cap for that triage, in USD (default 1.00; 0 = no calls)
 *   WAZUH_UNOWNED_ESCALATE_SLOT  (WAZ P12) a slot name in this org's roster that the same unowned escalation ALSO posts
 *                                one message to (default unset = inbox item + LUCID ask only, as before)
 *   WAZUH_PATCH_PROPOSALS_ENABLED (WAZ P12 R2) whether a CVE fix_needed verdict proposes a held package upgrade
 *                                (lib/wazuhPatchProposal.js). Default false: off, nothing is recorded or filed.
 *
 * Resolved fresh on every call through the house settings waterfall (configResolver.getSetting: org setting >
 * env > registry default), the same path as KUMA_AUTO_DIAGNOSE. Never a raw process.env read, never a value
 * frozen at require() time. Anything unreadable, non-integer or out of range falls back to the default, so with
 * no setting the behaviour is exactly the pre-WAZ-10 behaviour. Never throws.
 */

const DIGEST_HOURS_KEY = 'WAZUH_DIGEST_INTERVAL_HOURS';
const NOTIFY_LEVEL_KEY = 'WAZUH_ALERT_LEVEL';
const DIGEST_HOURS_DEFAULT = 24;
const NOTIFY_LEVEL_DEFAULT = 12;
const DIGEST_HOURS_RANGE = [1, 168];
const NOTIFY_LEVEL_RANGE = [1, 16];
const UNOWNED_ESCALATE_KEY = 'WAZUH_UNOWNED_ESCALATE_HOURS';
const UNOWNED_ESCALATE_DEFAULT = 4;
const UNOWNED_ESCALATE_RANGE = [0, 720]; // 0 = off; at most 30 days
const MODEL_TRIAGE_ENABLED_KEY = 'WAZUH_MODEL_TRIAGE_ENABLED';
const MODEL_TRIAGE_CEILING_KEY = 'WAZUH_MODEL_TRIAGE_COST_CEILING_USD_DAY';
const MODEL_TRIAGE_CEILING_DEFAULT = 1;
const MODEL_TRIAGE_CEILING_RANGE = [0, 100];
const UNOWNED_ESCALATE_SLOT_KEY = 'WAZUH_UNOWNED_ESCALATE_SLOT';
const UNOWNED_ESCALATE_SLOT_MAX = 64;
const PATCH_PROPOSALS_KEY = 'WAZUH_PATCH_PROPOSALS_ENABLED';
const HOUR_MS = 60 * 60 * 1000;

let _resolver = null;
/** Inject a getSetting(orgId, key) -> { value } (tests). null restores configResolver.getSetting. */
function setSettingsResolver(fn) { _resolver = typeof fn === 'function' ? fn : null; }

function intSetting(orgId, key, dflt, [min, max]) {
  try {
    const getSetting = _resolver || require('./configResolver.js').getSetting;
    const r = getSetting(orgId, key);
    const raw = r && r.value;
    if (raw == null || raw === '') return dflt;
    const n = Number(raw);
    return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
  } catch { return dflt; }
}

function digestHours(orgId) { return intSetting(orgId, DIGEST_HOURS_KEY, DIGEST_HOURS_DEFAULT, DIGEST_HOURS_RANGE); }
function digestEveryMs(orgId) { return digestHours(orgId) * HOUR_MS; }
function notifyLevel(orgId) { return intSetting(orgId, NOTIFY_LEVEL_KEY, NOTIFY_LEVEL_DEFAULT, NOTIFY_LEVEL_RANGE); }
/** WAZ P11 slice 2: hours before an unowned high/critical Wazuh governance incident escalates. 0 = off. */
function unownedEscalateHours(orgId) { return intSetting(orgId, UNOWNED_ESCALATE_KEY, UNOWNED_ESCALATE_DEFAULT, UNOWNED_ESCALATE_RANGE); }
/**
 * WAZ P12: the slot an unowned escalation also posts to, trimmed and lower-cased (slot names are). null = unset, blank
 * or unreadable. The name is NOT trusted here: escalateUnowned only posts when it is in the org's own roster.
 */
function unownedEscalateSlot(orgId) {
  try {
    const getSetting = _resolver || require('./configResolver.js').getSetting;
    const r = getSetting(orgId, UNOWNED_ESCALATE_SLOT_KEY);
    const raw = r && r.value;
    if (raw == null) return null;
    const v = String(raw).trim().toLowerCase();
    return v && v.length <= UNOWNED_ESCALATE_SLOT_MAX ? v : null;
  } catch { return null; }
}

/**
 * WAZ P12: model triage is on ONLY when this org has a stored setting of exactly 'true' (source 'setting'). The env
 * fallback and the registry default never enable it; anything unreadable is off (fail closed).
 */
function modelTriageEnabled(orgId) {
  try {
    const getSetting = _resolver || require('./configResolver.js').getSetting;
    const r = getSetting(orgId, MODEL_TRIAGE_ENABLED_KEY);
    return !!(r && r.source === 'setting' && String(r.value) === 'true');
  } catch { return false; }
}

/** WAZ P12: the per-org daily model-triage spend cap in USD; junk or out of range falls back to 1.00. Never throws. */
function modelTriageCostCeilingUsd(orgId) {
  try {
    const getSetting = _resolver || require('./configResolver.js').getSetting;
    const r = getSetting(orgId, MODEL_TRIAGE_CEILING_KEY);
    const raw = r && r.value;
    if (raw == null || raw === '') return MODEL_TRIAGE_CEILING_DEFAULT;
    const n = Number(raw);
    const [min, max] = MODEL_TRIAGE_CEILING_RANGE;
    return Number.isFinite(n) && n >= min && n <= max ? n : MODEL_TRIAGE_CEILING_DEFAULT;
  } catch { return MODEL_TRIAGE_CEILING_DEFAULT; }
}

/** WAZ P12 R2: true only when the org explicitly set WAZUH_PATCH_PROPOSALS_ENABLED to true. Anything else (unset, unreadable) = off. */
function patchProposalsEnabled(orgId) {
  try {
    const getSetting = _resolver || require('./configResolver.js').getSetting;
    const r = getSetting(orgId, PATCH_PROPOSALS_KEY);
    const raw = r && r.value;
    return raw === true || String(raw == null ? '' : raw).trim().toLowerCase() === 'true';
  } catch { return false; }
}

module.exports = {
  setSettingsResolver, digestHours, digestEveryMs, notifyLevel, unownedEscalateHours, unownedEscalateSlot, modelTriageEnabled, modelTriageCostCeilingUsd, patchProposalsEnabled, PATCH_PROPOSALS_KEY,
  MODEL_TRIAGE_ENABLED_KEY, MODEL_TRIAGE_CEILING_KEY, MODEL_TRIAGE_CEILING_DEFAULT, MODEL_TRIAGE_CEILING_RANGE,
  DIGEST_HOURS_KEY, NOTIFY_LEVEL_KEY, DIGEST_HOURS_DEFAULT, NOTIFY_LEVEL_DEFAULT, DIGEST_HOURS_RANGE, NOTIFY_LEVEL_RANGE,
  UNOWNED_ESCALATE_KEY, UNOWNED_ESCALATE_DEFAULT, UNOWNED_ESCALATE_RANGE, UNOWNED_ESCALATE_SLOT_KEY, UNOWNED_ESCALATE_SLOT_MAX,
};
