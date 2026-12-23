import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, connect, pgUrl, type Worker } from './harness.js';

/**
 * Migration safety on a real PostgreSQL server, using the project's OWN runner exactly
 * as production runs it at boot: every file applies once, in name order, concurrent
 * boots serialise, re-runs are no-ops, and a failing migration leaves no partial state.
 */

const { runMigrations } = await import('../../db/migrate.js');

const files = readdirSync(fileURLToPath(new URL('../../../migrations/', import.meta.url)))
  .filter((f) => f.endsWith('.sql'))
  .sort();

let admin: Worker;
const created: string[] = [];

async function freshDatabase(): Promise<{ url: string; pool: pg.Pool }> {
  const name = `mig_${String(Date.now())}_${String(Math.floor(Math.random() * 1e6))}`;
  await admin.query(`CREATE DATABASE ${name}`);
  created.push(name);
  const u = new URL(pgUrl());
  u.pathname = `/${name}`;
  const url = u.toString();
  return { url, pool: new pg.Pool({ connectionString: url, max: 4 }) };
}

beforeAll(async () => {
  admin = await connect();
});

afterAll(async () => {
  for (const name of created) {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
  }
  await admin.end();
});

describe('migrations — deployment-sequence safety (real PostgreSQL)', () => {
  it('two concurrent boots on an EMPTY database apply every file exactly once, in order', async () => {
    const { pool } = await freshDatabase();
    try {
      const [a, b] = await Promise.all([as(pool, runMigrations), as(pool, runMigrations)]);
      expect([...a.applied, ...b.applied].sort()).toEqual(files);
      const rows = await pool.query<{ name: string }>('SELECT name FROM _migrations ORDER BY name');
      expect(rows.rows.map((r) => r.name)).toEqual(files);
    } finally {
      await pool.end();
    }
  });

  it('a re-run on an up-to-date database is a no-op', async () => {
    const { pool } = await freshDatabase();
    try {
      await as(pool, runMigrations);
      const again = await as(pool, runMigrations);
      expect(again.applied).toEqual([]);
      expect(again.alreadyApplied).toBe(files.length);
    } finally {
      await pool.end();
    }
  });

  it('every migration is re-executable (idempotent DDL) — safe if a boot crashed mid-run', async () => {
    const { pool } = await freshDatabase();
    try {
      await as(pool, runMigrations);
      // Simulate "applied but not recorded" (crash between DDL and bookkeeping): forget
      // the records and run everything again. Idempotent DDL must succeed.
      await pool.query('DELETE FROM _migrations');
      const rerun = await as(pool, runMigrations);
      expect(rerun.applied).toEqual(files);
    } finally {
      await pool.end();
    }
  });

  it('the runner releases its lock — a later boot is never blocked by an earlier one', async () => {
    const { pool } = await freshDatabase();
    try {
      await as(pool, runMigrations);
      const locks = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'",
      );
      expect(locks.rows[0]!.n).toBe(0);
      const second = await Promise.race([
        as(pool, runMigrations).then(() => 'completed'),
        new Promise((r) => setTimeout(() => r('blocked'), 15_000)),
      ]);
      expect(second).toBe('completed');
    } finally {
      await pool.end();
    }
  });
});

/**
 * A faithful emulation of PgBouncer TRANSACTION pooling (Neon's `-pooler` endpoints):
 * a "checked-out" client is NOT a stable server connection — each standalone statement,
 * and each BEGIN…COMMIT block, may run on a different server backend. Real PostgreSQL
 * then shows what session-scoped state (e.g. `pg_advisory_lock`) does in that mode.
 */
function transactionPooled(servers: pg.Pool[]) {
  let rr = 0;
  const pick = () => servers[rr++ % servers.length]!;
  return {
    connect() {
      let pinned: pg.PoolClient | undefined;
      return Promise.resolve({
        async query(sql: string, params?: unknown[]) {
          const isBegin = /^\s*BEGIN\b/i.test(sql);
          const isEnd = /^\s*(COMMIT|ROLLBACK)\b/i.test(sql);
          if (isBegin) pinned = await pick().connect();
          const c = pinned ?? (await pick().connect());
          try {
            return await c.query(sql, params as never);
          } finally {
            if (!pinned || isEnd) {
              c.release();
              if (isEnd) pinned = undefined;
            }
          }
        },
        release() {},
      });
    },
  };
}

describe('migrations under PgBouncer-style TRANSACTION pooling (DB-1)', () => {
  it('the runner leaves NO advisory lock behind, so the next boot is never blocked', async () => {
    const { url } = await freshDatabase();
    // Three distinct server backends behind the "pooler".
    const servers = [0, 1, 2].map(() => new pg.Pool({ connectionString: url, max: 1 }));
    const probe = new pg.Pool({ connectionString: url, max: 1 });
    try {
      await as(transactionPooled(servers), runMigrations);
      const held = await probe.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted",
      );
      expect(held.rows[0]!.n).toBe(0); // a leaked session lock would block every later boot
      const next = await Promise.race([
        as(transactionPooled(servers), runMigrations).then(() => 'completed'),
        new Promise((r) => setTimeout(() => r('blocked'), 10_000)),
      ]);
      expect(next).toBe('completed');
    } finally {
      for (const s of servers) await s.end();
      await probe.end();
    }
  });
});
