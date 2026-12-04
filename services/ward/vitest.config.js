import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: '.',
    // No test may reach the real network (FreeTSA, gitea, webhooks): non-loopback connects fail closed.
    setupFiles: ['./test/helpers/denyNetwork.js'],
  }
});
