'use strict';

/**
 * AQ-9H LADON Phase 3 tranche 2c: a person's choice on an approval card applies their brief settings.
 *
 * Owner rule (2026-11-13): never make the owner type or copy a command. Changing the brief schedule
 * is human-only (PUT /api/v1/ladon/brief/settings 403s an agent), so an agent files a `quox ask`
 * card with the choices ("08:00 London, Mon-Fri", "Not yet, leave it off") and REGISTERS its id
 * (POST /api/v1/ladon/brief/settings/asks). Registering changes nothing. The brief scheduler tick
 * then checks each pending registered ask against auth's stored item and applies ONLY when:
 *
 *   - the item is the registering org's, resolved, response.action 'answer', responded_by set;
 *   - the responder is a PERSON (isHumanResponse below): auth's /respond is human-only
 *     (requireHumanDecider), a keyed internal resolve stamps decision_proof (only 'human_token' is a
 *     proven person), and the responder is not one of the org's agent users (auth's
 *     /api/internal/orgs/:orgId/agent-users, actor_type 'agent');
 *   - the chosen option's LABEL parses under the strict grammar (parseChoiceLabel).
 *
 * The settings written are the RESPONDER's own, never the registrar's. Anything else closes the ask
 * without applying: denied/cancelled/withdrawn -> declined, expired -> expired, a label outside the
 * grammar, an agent responder or another org's item -> rejected.
 *
 * VULCAN T2c review (2026-11-13), purpose binding. A card counts ONLY when it was made FOR this:
 *   - payload.kind === 'ladon.brief.settings' (auth keeps the stamp only on an exact allowlist match,
 *     services/auth/lib/decisions.js DECISION_KINDS; an auth that drops it means the card never applies);
 *   - it was created by the registrar: auth's created_by when the item read carries it, else only when
 *     the collector filed the card itself with the registrar's own bearer (origin 'ask',
 *     POST /api/v1/ladon/brief/settings/ask), never on a bare --from-approval registration;
 *   - it was created no later than it was registered, and answered after it was registered (a card
 *     answered before registration never applies);
 *   - the answer is mapped by OPTION KEY to a server-defined preset (PRESETS below), and the stored label
 *     must equal that preset's label exactly. The one off label is matched exactly, never by substring.
 *
 * Loop triad: a non-2xx from auth is an ERROR (counted, attempts++, backoff), never a decision; after
 * MAX_ASK_ERRORS the ask is retired as expired. An ask older than MAX_ASK_AGE_MS is retired too.
 * At most ASKS_PER_TICK checks per tick. The service key is sent, never logged.
 *
 * AQ-9H LADON-P7: the checker itself now lives in settingsAsks.js (shared with the rhythm's
 * rhythmSettingsAsks.js, unchanged in behaviour); this file is the brief's SPEC (kind, presets, grammar,
 * store, log tag, witness values) and keeps its exports.
 */

const Shared = require('./settingsAsks.js');

const ZONES = Object.freeze({ London: 'Europe/London', UTC: 'UTC' });
const WEEKDAYS = 'mon,tue,wed,thu,fri';
const EVERY_DAY = 'mon,tue,wed,thu,fri,sat,sun';
const CHOICE = new RegExp(`^(([01]\\d|2[0-3]):[0-5]\\d) (${Object.keys(ZONES).join('|')}), (Mon-Fri|every day)$`);

const ASK_KIND = 'ladon.brief.settings';
const OFF_LABEL = 'Not yet, leave it off';
const ASK_TITLE = 'Ladon: when should your daily office brief arrive?';
const ASK_EXPIRES_SECONDS = 2 * 24 * 3600;
/** The server-defined choices on a brief-settings card, by option key. The card is filed with exactly these. */
const PRESETS = Object.freeze({
  a: Object.freeze({ label: '08:00 London, Mon-Fri', patch: Object.freeze({ enabled: true, hour: '08:00', tz: 'Europe/London', days: WEEKDAYS }) }),
  b: Object.freeze({ label: '07:00 London, Mon-Fri', patch: Object.freeze({ enabled: true, hour: '07:00', tz: 'Europe/London', days: WEEKDAYS }) }),
  c: Object.freeze({ label: '08:00 London, every day', patch: Object.freeze({ enabled: true, hour: '08:00', tz: 'Europe/London', days: EVERY_DAY }) }),
  d: Object.freeze({ label: OFF_LABEL, patch: Object.freeze({ enabled: false }) }),
});
const ASK_RECOMMEND = 'a';
const ASK_DEFAULT = 'd';

/**
 * The strict label grammar. Returns the settings patch, or null when the label is not understood.
 *   "HH:MM <Zone>, Mon-Fri" | "HH:MM <Zone>, every day"  -> on, at that hour, zone from ZONES
 *   exactly "Not yet, leave it off"                       -> off (nothing else changes)
 */
function parseChoiceLabel(label) {
  if (typeof label !== 'string') return null;
  const t = label.trim();
  if (t === OFF_LABEL) return { enabled: false };
  const m = CHOICE.exec(t);
  if (!m) return null;
  return { enabled: true, hour: m[1], tz: ZONES[m[3]], days: m[4] === 'Mon-Fri' ? WEEKDAYS : EVERY_DAY };
}

const SPEC = Object.freeze({
  kind: ASK_KIND,
  wrongKindReason: 'not_a_brief_settings_card',
  presets: PRESETS,
  parseChoiceLabel,
  loadStore: () => require('./briefStore.js'),
  logTag: '[ladon brief]',
  witnessValues: (settings) => ({ enabled: !!settings.enabled, hour: settings.hour, tz: settings.tz, days: settings.days.join(',') }),
});

const { isHumanResponse, askBackoffMs, authTimeMs, ASKS_PER_TICK, MAX_ASK_ERRORS, MAX_ASK_AGE_MS } = Shared;
/** The option key on an answered card -> the preset patch, or null (unknown key, or a stored label that is not the preset's exactly). */
function presetFor(options, key) { return Shared.presetFor(SPEC, options, key); }
/** The purpose binding (VULCAN T2c FIND 1): null when the card is bound to this ask, else the rejection reason. */
function bindingProblem(item, a) { return Shared.bindingProblem(SPEC, item, a); }
function createAskChecker(deps = {}) { return Shared.createAskChecker(SPEC, deps); }

module.exports = {
  createAskChecker, parseChoiceLabel, isHumanResponse, askBackoffMs, presetFor, bindingProblem, authTimeMs,
  ASK_KIND, OFF_LABEL, ASK_TITLE, ASK_EXPIRES_SECONDS, ASK_RECOMMEND, ASK_DEFAULT, PRESETS,
  ZONES, ASKS_PER_TICK, MAX_ASK_ERRORS, MAX_ASK_AGE_MS,
};
