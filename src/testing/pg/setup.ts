import { AsyncLocalStorage } from 'node:async_hooks';
import { inject, vi } from 'vitest';
import type * as PoolModule from '../../db/pool.js';

/**
 * Per-test-file setup for the real-PostgreSQL harness.
 *
 * 1. Points the app at the disposable database BEFORE any app module is imported (the
 *    env module parses `process.env` at import time).
 * 2. Routes `getPool()` through an AsyncLocalStorage, so a test can run the UNMODIFIED
 *    repository/service code on a specific dedicated connection (= its own Postgres
 *    backend process) to simulate independent workers racing. Outside a routed scope
 *    the app's real pool is used.
 */
process.env['DATABASE_URL'] = inject('pgUrl');

const g = globalThis as { __pgRoute?: AsyncLocalStorage<unknown> };
g.__pgRoute ??= new AsyncLocalStorage<unknown>();

vi.mock('../../db/pool.js', async (importOriginal) => {
  const real = await importOriginal<typeof PoolModule>();
  const route = (globalThis as { __pgRoute?: AsyncLocalStorage<unknown> }).__pgRoute;
  return {
    ...real,
    getPool: () => (route?.getStore() as ReturnType<typeof real.getPool> | undefined) ?? real.getPool(),
  };
});
