'use strict';

/**
 * Collector face of the ONE chat secret scrub (services/shared/chatSecretScrub.cjs, also used by auth's message
 * store; the browser copy is src/lib/chatSecretScrub.js, pinned identical by a parity test). VAULT-OAUTH P4, VULCAN V5.
 * services/shared is COPY'd to /app/services-shared in the collector image (see Dockerfile), and sits at
 * ../../shared in the repo. Fails LOUD if neither resolves: a chat path must never run without the scrub.
 */
function load() {
  const errors = [];
  for (const p of ['../../shared/chatSecretScrub.cjs', '../services-shared/chatSecretScrub.cjs']) {
    try { return require(p); } catch (e) { if (e && e.code === 'MODULE_NOT_FOUND') errors.push(p); else throw e; }
  }
  throw new Error(`chatSecretScrub: shared module not found (tried ${errors.join(', ')})`);
}

module.exports = load();
