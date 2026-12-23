import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { instrumentPool } from '../../db/pool.js';
import { withDbTiming, type DbTiming } from '../../lib/dbTiming.js';
import { pgUrl } from './harness.js';

/**
 * PERF-4 instrumentation against REAL PostgreSQL: per-request DB round trips are
 * counted once each and attributed to the request that ISSUED them — including
 * under pool contention, where pg-pool hands a released client to a waiting
 * request from inside the RELEASING request's async context.
 */

const pools: pg.Pool[] = [];

function newPool(max: number): pg.Pool {
  const pool = new pg.Pool({ connectionString: pgUrl(), max });
  instrumentPool(pool);
  pools.push(pool);
  return pool;
}

afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.end();
});

const fresh = (): DbTiming => ({ queries: 0, ms: 0 });

describe('DB timing instrumentation (real PostgreSQL)', () => {
  it('counts pool.query and checked-out client queries exactly once each', async () => {
    const pool = newPool(2);
    const timing = fresh();
    await withDbTiming(timing, async () => {
      await pool.query('SELECT 1');
      await pool.query('SELECT $1::int AS n', [2]);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT 3');
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    });
    expect(timing.queries).toBe(5);
    expect(timing.ms).toBeGreaterThan(0);
  });

  it('ignores work outside any request and leaves results intact', async () => {
    const pool = newPool(1);
    const { rows } = await pool.query<{ n: number }>('SELECT 7 AS n');
    expect(rows[0]!.n).toBe(7);
  });

  it('attributes a waiting request to ITSELF under contention, not to the releaser', async () => {
    const pool = newPool(1);
    const a = fresh();
    const b = fresh();

    let releaseA!: () => void;
    const aHolds = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let aCheckedOut!: () => void;
    const aReady = new Promise<void>((resolve) => {
      aCheckedOut = resolve;
    });

    const requestA = withDbTiming(a, async () => {
      const client = await pool.connect();
      await client.query('SELECT 1');
      aCheckedOut();
      await aHolds;
      client.release(); // hands the ONLY client to B from A's async context
    });

    await aReady;
    const waitStart = performance.now();
    const requestB = withDbTiming(b, async () => {
      await pool.query('SELECT 2'); // must wait for A's release
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    releaseA();
    await Promise.all([requestA, requestB]);
    const waited = performance.now() - waitStart;

    expect(a.queries).toBe(1);
    expect(b.queries).toBe(1);
    // B's DB time includes its pool wait (what the request actually experienced).
    expect(b.ms).toBeGreaterThanOrEqual(140);
    expect(b.ms).toBeLessThanOrEqual(waited + 5);
  });

  it('a client reused by pool.query after an app checkout is not double-counted', async () => {
    const pool = newPool(1);
    const t = fresh();
    await withDbTiming(t, async () => {
      const client = await pool.connect();
      await client.query('SELECT 1');
      client.release();
      // The per-checkout wrapper is gone: pg-pool sees the plain prototype method.
      expect(Object.prototype.hasOwnProperty.call(client, 'query')).toBe(false);
      await pool.query('SELECT 2'); // same physical client, via pg-pool internals
      const again = await pool.connect(); // re-wrapped for a new checkout
      await again.query('SELECT 3');
      again.release();
    });
    expect(t.queries).toBe(3);
  });

  it('a failed query is still counted and the error still propagates', async () => {
    const pool = newPool(1);
    const t = fresh();
    await withDbTiming(t, async () => {
      await expect(pool.query('SELECT * FROM no_such_table_perf4')).rejects.toThrow();
    });
    expect(t.queries).toBe(1);
  });
});
