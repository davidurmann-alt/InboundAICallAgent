import { defineConfig } from 'vitest/config';

/**
 * Real-PostgreSQL harness (`npm run test:pg`): concurrency, crash and migration tests
 * that the in-memory repository cannot prove. Runs against a DISPOSABLE database only
 * (see src/testing/pg/globalSetup.ts) — never production.
 */
export default defineConfig({
  test: {
    include: ['src/**/*.pg.test.ts'],
    environment: 'node',
    globalSetup: ['./src/testing/pg/globalSetup.ts'],
    setupFiles: ['./src/testing/pg/setup.ts'],
    fileParallelism: false,
    env: { NODE_ENV: 'test', RETELL_API_KEY: '', GUIDED_BOOST_API_KEY: '' },
    clearMocks: true,
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
