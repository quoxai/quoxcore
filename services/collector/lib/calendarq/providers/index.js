'use strict';

/**
 * AQ-9H LADON-P1B: Calendar-Q provider selection, used by syncWorker.js, execute.js and reconcile.js.
 *
 * providerForConnection(orgId, connection) returns an adapter with one interface:
 *   { name, resolveCredential(orgId, credentialRef, opts), getAccessToken, listEventsWindow, insertEvent,
 *     getEvent, normalizeEvent }
 *   - provider 'fixture' -> lib/fixtureProviderGate.js runs FIRST (instance setting FIXTURE_PROVIDERS on AND a
 *     scratch-marked org); a refusal throws a CalendarProviderError-shaped error with code
 *     fixture_provider_refused and the failed condition(s). Never a fallback to Google.
 *   - anything else -> providers/google.js, exactly as before (late-bound, so behaviour is unchanged).
 */

const google = require('./google');
const fixture = require('./fixture');
const { assertFixtureProviderAllowed } = require('../../fixtureProviderGate');

const googleAdapter = Object.freeze({
  name: 'google',
  resolveCredential: (...a) => google.resolveGoogleCredential(...a),
  getAccessToken: (...a) => google.getAccessToken(...a),
  listEventsWindow: (...a) => google.listEventsWindow(...a),
  listCalendars: (...a) => google.listCalendars(...a),
  insertEvent: (...a) => google.insertEvent(...a),
  getEvent: (...a) => google.getEvent(...a),
  normalizeEvent: (...a) => google.normalizeEvent(...a),
});

const fixtureAdapter = Object.freeze({
  name: 'fixture',
  resolveCredential: (...a) => fixture.resolveCredential(...a),
  getAccessToken: (...a) => fixture.getAccessToken(...a),
  listEventsWindow: (...a) => fixture.listEventsWindow(...a),
  listCalendars: (...a) => fixture.listCalendars(...a),
  insertEvent: (...a) => fixture.insertEvent(...a),
  getEvent: (...a) => fixture.getEvent(...a),
  normalizeEvent: (...a) => fixture.normalizeEvent(...a),
});

function providerForConnection(orgId, connection) {
  if (connection && connection.provider === 'fixture') {
    assertFixtureProviderAllowed(orgId, { surface: 'calendarq' });
    return fixtureAdapter;
  }
  return googleAdapter;
}

module.exports = { providerForConnection, googleAdapter, fixtureAdapter };
