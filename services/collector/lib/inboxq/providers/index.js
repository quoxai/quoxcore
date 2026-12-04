'use strict';

/**
 * AQ-9H LADON-P1B: InboxQ mail provider selection. Exports the SAME names as lib/inboxq/imap.js, so
 * api.js, syncWorker.js and the scheduler wiring require this instead of imap.js with no other change.
 *
 * Each IO call is routed by its `pass`:
 *   - a fixture capability (minted only by providers/fixture.js after lib/fixtureProviderGate.js passed)
 *     -> the gate is checked AGAIN for the capability's org, then the fixture provider serves it;
 *   - anything else (a real vault password string) -> imap.js, exactly as before.
 * A refused gate throws fixture_provider_refused; nothing falls back to the real provider.
 */

const imap = require('../imap');
const fixture = require('./fixture');
const { assertFixtureProviderAllowed } = require('../../fixtureProviderGate');

const IO_FUNCTIONS = [
  'fetchSince', 'fetchByUids', 'fetchByMessageId', 'listFolders', 'listFoldersDetailed', 'createImapFolder',
  'moveMessages', 'setMessageFlags', 'indexOlder', 'fetchFolderState',
];

function route(name) {
  return async function dispatch(args = {}) {
    if (fixture.isFixtureCapability(args && args.pass)) {
      assertFixtureProviderAllowed(args.pass.orgId, { surface: 'inboxq' });
      return fixture[name](args);
    }
    return imap[name](args);
  };
}

/**
 * AQ-9E: fixture seed dates re-anchored to `now`. Only a fixture capability is served (gate re-checked);
 * any other `pass` returns null, so a real account never has its stored dates rewritten.
 */
async function fixtureSeedDates(args = {}) {
  if (!fixture.isFixtureCapability(args && args.pass)) return null;
  assertFixtureProviderAllowed(args.pass.orgId, { surface: 'inboxq' });
  return fixture.seedDates(args);
}

const routed = {};
for (const name of IO_FUNCTIONS) routed[name] = route(name);

module.exports = {
  ...imap,
  ...routed,
  IO_FUNCTIONS,
  isFixtureCapability: fixture.isFixtureCapability,
  fixtureSeedDates,
};
