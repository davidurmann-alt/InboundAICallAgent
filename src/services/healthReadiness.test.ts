import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as EnvModule from '../config/env.js';

/**
 * Render health checks time out after 5 s. The readiness DB ping must answer
 * (503 / not_ready) well inside that window when the database hangs, instead of
 * waiting for the pool's 10 s connect timeout.
 */

const query = vi.hoisted(() => ({ impl: (): Promise<unknown> => Promise.resolve({ rows: [] }) }));

vi.mock('../config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EnvModule>();
  return {
    ...actual,
    databaseEnabled: true,
    env: { ...actual.env, RETELL_API_KEY: 'k', GUIDED_BOOST_API_KEY: 'g' },
  };
});
vi.mock('../db/pool.js', () => ({
  getPool: () => ({ query: () => query.impl() }),
}));

const { getReadiness, DB_CHECK_TIMEOUT_MS } = await import('./health.service.js');

afterEach(() => {
  vi.useRealTimers();
});

describe('readiness — bounded database ping', () => {
  it('is ready when the database answers', async () => {
    query.impl = () => Promise.resolve({ rows: [] });
    const result = await getReadiness();
    expect(result.status).toBe('ready');
    expect(result.checks['database']).toEqual({ status: 'up' });
  });

  it('reports not_ready at the 2 s bound when the database hangs', async () => {
    vi.useFakeTimers();
    query.impl = () => new Promise(() => undefined); // never settles
    const pending = getReadiness();
    await vi.advanceTimersByTimeAsync(DB_CHECK_TIMEOUT_MS);
    const result = await pending;
    expect(result.status).toBe('not_ready');
    expect(result.checks['database']).toEqual({ status: 'down' });
    expect(DB_CHECK_TIMEOUT_MS).toBeLessThan(5_000); // inside Render's window
  });

  it('reports not_ready when the database errors', async () => {
    query.impl = () => Promise.reject(new Error('ECONNREFUSED'));
    expect((await getReadiness()).status).toBe('not_ready');
  });
});
