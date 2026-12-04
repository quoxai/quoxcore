'use strict';

/**
 * AQ-9H LADON Phase 7: a person's choice on an approval card applies their daily close and weekly review settings.
 *
 * The same mechanism as the office brief's (briefSettingsAsks.js; read its header for every rule), on the SHARED
 * checker (settingsAsks.js). Changing the rhythm is human-only (PUT /api/v1/ladon/rhythm/settings 403s an agent),
 * so Ladon (or the person) files a card through POST /api/v1/ladon/rhythm/settings/ask, or registers one filed
 * elsewhere through POST /api/v1/ladon/rhythm/settings/asks. The rhythm scheduler tick (rhythmScheduler.js) then
 * applies ONLY a proven PERSON's answer, to the RESPONDER's own rhythm settings, when:
 *   - the card carries payload.kind 'ladon.rhythm.settings' (auth DECISION_KINDS keeps it on an exact match); a
 *     brief-settings card never counts here, and a rhythm card never counts for the brief;
 *   - it was created by the registrar, no later than its registration, and answered after it;
 *   - the answer's OPTION KEY names a server preset and the stored label is that preset's exactly, and the label
 *     parses under the strict grammar below to the preset's own patch.
 * Every non-answer closes without applying (declined, expired, rejected).
 *
 * The person's zone and quiet hours stay their brief settings; nothing here changes them.
 */

const Shared = require('./settingsAsks.js');

const DAYS = Object.freeze({ Monday: 'mon', Tuesday: 'tue', Wednesday: 'wed', Thursday: 'thu', Friday: 'fri', Saturday: 'sat', Sunday: 'sun' });
const HHMM = '(?:[01]\\d|2[0-3]):[0-5]\\d';
const DAY = `(${Object.keys(DAYS).join('|')})`;
const BOTH = new RegExp(`^Daily close at (${HHMM}), weekly review ${DAY} (${HHMM})$`);
const CLOSE_ONLY = new RegExp(`^Daily close only at (${HHMM})$`);
const REVIEW_ONLY = new RegExp(`^Weekly review only, ${DAY} (${HHMM})$`);

const ASK_KIND = 'ladon.rhythm.settings';
const OFF_LABEL = 'Not yet, leave it off';
const ASK_TITLE = 'Ladon: when should your daily close and weekly review arrive?';
const ASK_EXPIRES_SECONDS = 2 * 24 * 3600;

/**
 * The strict label grammar. Returns the rhythm settings patch (rhythmStore dotted keys), or null.
 *   "Daily close at HH:MM, weekly review <Weekday> HH:MM" -> both on, at those times
 *   "Daily close only at HH:MM"                           -> close on at that time, review off
 *   "Weekly review only, <Weekday> HH:MM"                 -> review on that day and time, close off
 *   exactly "Not yet, leave it off"                       -> both off (no hour or day changes)
 * <Weekday> is a full English day name, capitalised (Monday ... Sunday). Nothing else is understood.
 */
function parseChoiceLabel(label) {
  if (typeof label !== 'string') return null;
  const t = label.trim();
  if (t === OFF_LABEL) return { 'ladon.close.enabled': false, 'ladon.review.enabled': false };
  let m = BOTH.exec(t);
  if (m) {
    return {
      'ladon.close.enabled': true, 'ladon.close.hour': m[1],
      'ladon.review.enabled': true, 'ladon.review.day': DAYS[m[2]], 'ladon.review.hour': m[3],
    };
  }
  m = CLOSE_ONLY.exec(t);
  if (m) return { 'ladon.close.enabled': true, 'ladon.close.hour': m[1], 'ladon.review.enabled': false };
  m = REVIEW_ONLY.exec(t);
  if (m) return { 'ladon.close.enabled': false, 'ladon.review.enabled': true, 'ladon.review.day': DAYS[m[1]], 'ladon.review.hour': m[2] };
  return null;
}

const preset = (label) => Object.freeze({ label, patch: Object.freeze(parseChoiceLabel(label)) });
/** The server-defined choices on a rhythm-settings card, by option key. The card is filed with exactly these. */
const PRESETS = Object.freeze({
  a: preset('Daily close at 17:30, weekly review Friday 16:00'),
  b: preset('Daily close only at 18:00'),
  c: preset('Weekly review only, Friday 16:00'),
  d: preset(OFF_LABEL),
});
const ASK_RECOMMEND = 'a';
const ASK_DEFAULT = 'd';

const SPEC = Object.freeze({
  kind: ASK_KIND,
  wrongKindReason: 'not_a_rhythm_settings_card',
  presets: PRESETS,
  parseChoiceLabel,
  loadStore: () => require('./rhythmStore.js'),
  logTag: '[ladon rhythm]',
  witnessValues: (s) => ({
    close_enabled: !!s['ladon.close.enabled'], close_hour: s['ladon.close.hour'],
    review_enabled: !!s['ladon.review.enabled'], review_day: s['ladon.review.day'], review_hour: s['ladon.review.hour'],
  }),
});

const { isHumanResponse, askBackoffMs, authTimeMs, ASKS_PER_TICK, MAX_ASK_ERRORS, MAX_ASK_AGE_MS } = Shared;
function presetFor(options, key) { return Shared.presetFor(SPEC, options, key); }
function bindingProblem(item, a) { return Shared.bindingProblem(SPEC, item, a); }
function createAskChecker(deps = {}) { return Shared.createAskChecker(SPEC, deps); }

module.exports = {
  createAskChecker, parseChoiceLabel, isHumanResponse, askBackoffMs, presetFor, bindingProblem, authTimeMs,
  ASK_KIND, OFF_LABEL, ASK_TITLE, ASK_EXPIRES_SECONDS, ASK_RECOMMEND, ASK_DEFAULT, PRESETS,
  DAYS, ASKS_PER_TICK, MAX_ASK_ERRORS, MAX_ASK_AGE_MS,
};
