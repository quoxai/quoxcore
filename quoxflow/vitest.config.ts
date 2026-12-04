import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Use forks instead of threads — isolated-vm's native bindings
    // are not compatible with Node.js worker_threads
    pool: 'forks',
    // undici fetch delegates to globalThis.fetch in tests (see file header).
    setupFiles: ['./test/setup/undici-fetch-delegate.ts'],
  },
});
