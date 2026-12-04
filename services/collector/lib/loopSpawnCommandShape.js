'use strict';

/**
 * VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the ONE command shape a QLoop before_start
 * checkpoint approval may mint a Bastion grant for: devLoopSpawner.buildDeliveryCommand()
 * with the agent API on its fixed loopback default. Auth enforces this in
 * services/auth/lib/loopSpawnCommandShape.js; this is a byte-identical copy, pinned by
 * test/loopSpawnCommandShape.test.js (fails if the template changes or the copies drift).
 */
const LOOP_SPAWN_COMMAND_RE = /^printf '%s' '[A-Za-z0-9+/]+={0,2}' \| base64 -d \| curl -s -m 25 -X POST -H 'Content-Type: application\/json' --data-binary @- http:\/\/127\.0\.0\.1:9847\/api\/v1\/dev\/invoke$/;

module.exports = { LOOP_SPAWN_COMMAND_RE };
