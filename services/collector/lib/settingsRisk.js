'use strict';

/**
 * settingsRisk.js: risk class of each org setting for AGENT writes (chat tool settings_set).
 *
 * DENY BY DEFAULT. An agent write to a key not listed in SAFE_SETTINGS files a HIGH RISK human approval card
 * bound to the exact key and value (approvalGate input fingerprint). A new setting added later without a
 * class here is therefore high risk until someone reviews it. The human CLI and dashboard call the settings
 * route directly and are not affected.
 *
 * A key is SAFE only if it is clearly harmless UX: it cannot change where data goes, who can act, what is
 * fetched or run, providers or URLs, egress or search, backup, auth/approval/governance behaviour, licence
 * or feature gates, or Brain sources and retention. When in doubt it is high risk.
 */

const SAFE_SETTINGS = Object.freeze({
  NOTESQ_AUTOSAVE_MS: 'editor autosave debounce delay in the NotesQ UI; changes timing only, not what is stored or where',
  NOTESQ_DEFAULT_COLLECTION: 'which of the org\'s own NotesQ collections new notes are filed into by default; organisational UX, no data leaves the org',
});

const normKey = (k) => String(k == null ? '' : k).trim().toUpperCase();

function isSafeSetting(key) {
  return Object.prototype.hasOwnProperty.call(SAFE_SETTINGS, normKey(key));
}

/** Everything not explicitly SAFE (including unknown and future keys) is high risk. */
function settingRiskClass(key) {
  return isSafeSetting(key) ? 'safe' : 'high';
}

module.exports = { SAFE_SETTINGS, isSafeSetting, settingRiskClass };
