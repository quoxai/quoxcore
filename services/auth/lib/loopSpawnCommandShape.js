/**
 * VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the ONE command shape a QLoop before_start
 * checkpoint approval may mint a Bastion grant for.
 *
 * It is the exact template of collector/lib/devLoopSpawner.js buildDeliveryCommand()
 * with the agent API pinned to its fixed loopback default: a base64 signed envelope
 * piped to the host agent's /api/v1/dev/invoke, nothing before it, nothing after it.
 * The collector keeps a byte-identical copy (services/collector/lib/loopSpawnCommandShape.js)
 * and its test (test/loopSpawnCommandShape.test.js) fails if buildDeliveryCommand's
 * output stops matching, or if this copy and the collector copy drift apart.
 */
export const LOOP_SPAWN_COMMAND_RE = /^printf '%s' '[A-Za-z0-9+/]+={0,2}' \| base64 -d \| curl -s -m 25 -X POST -H 'Content-Type: application\/json' --data-binary @- http:\/\/127\.0\.0\.1:9847\/api\/v1\/dev\/invoke$/;
