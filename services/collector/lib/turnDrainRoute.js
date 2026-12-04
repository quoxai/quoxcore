'use strict';
/**
 * QUOXON build drain (2026-11-08): GET /api/internal/turns/in-flight.
 *
 * The build daemon asks this before it recreates the collector container, and
 * waits while chat turns are running, so a deploy stops killing in-flight
 * turns ("The server no longer knows this turn").
 *
 * Internal service key only (fail closed). Org-agnostic: the body is a single
 * count, never an org, user, conversation, turn id or any turn content.
 */

const { requireInternalServiceKey } = require('./internalServiceAuth.js');

function registerTurnDrainRoute(app, { registry }) {
  app.get('/api/internal/turns/in-flight', requireInternalServiceKey, (req, res) => {
    res.json({ in_flight: registry.runningCount() });
  });
}

module.exports = { registerTurnDrainRoute };
