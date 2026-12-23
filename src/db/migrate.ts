import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PoolClient } from 'pg';
import { getPool, closePool } from './pool.js';
import { logger } from '../lib/logger.js';

/**
 * Minimal, dependency-free migration runner.
 *
 * Applies every `*.sql` file in `migrations/` (sorted by name) that has not yet been
 * recorded in a `_migrations` bookkeeping table, so running it at startup is safe and
 * needs no manual step on deploy.
 *
 * Concurrency + pooler safety (Phase 3 DB-1): each file runs in its OWN transaction
 * that first takes a TRANSACTION-scoped advisory lock (`pg_advisory_xact_lock`) and then
 * re-checks `_migrations` under that lock. Concurrent boots therefore serialise and apply
 * each file exactly once, and nothing session-scoped outlives a transaction. The previous
 * SESSION lock (`pg_advisory_lock` … `pg_advisory_unlock`) was unsafe behind PgBouncer
 * transaction pooling (e.g. Neon `-pooler` endpoints): the lock and the unlock could run on
 * different server connections, leaking the lock so the NEXT boot blocked forever
 * (reproduced against real PostgreSQL in src/testing/pg/migrations.pg.test.ts).
 *
 * The connection string is never read or logged here — the pool owns it.
 */

// Arbitrary, stable lock id shared by all instances of this service.
const MIGRATION_LOCK_ID = 727_413;

/** Absolute path to the committed migrations directory (works from src/ and dist/). */
function migrationsDir(): string {
  return fileURLToPath(new URL('../../migrations/', import.meta.url));
}

type Queryable = Pick<PoolClient, 'query'>;

/** Runs `fn` inside one transaction that holds the migration lock for its duration. */
async function inLockedTransaction<T>(client: Queryable, fn: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
    const result = await fn();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function runMigrations(): Promise<{ applied: string[]; alreadyApplied: number }> {
  const pool = getPool();
  const client = await pool.connect();
  const applied: string[] = [];
  let alreadyApplied = 0;

  try {
    await inLockedTransaction(client, async () => {
      await client.query(
        `CREATE TABLE IF NOT EXISTS _migrations (
           name       TEXT PRIMARY KEY,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`,
      );
    });

    const dir = migrationsDir();
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

    for (const file of files) {
      const sql = await readFile(join(dir, file), 'utf8');
      const didApply = await inLockedTransaction(client, async () => {
        // Re-checked UNDER the lock: another booting instance may have just applied it.
        const done = await client.query('SELECT 1 FROM _migrations WHERE name = $1', [file]);
        if ((done.rowCount ?? 0) > 0) return false;
        await client.query(sql);
        await client.query('INSERT INTO _migrations (name) VALUES ($1)', [file]);
        return true;
      });
      if (didApply) {
        applied.push(file);
        logger.info({ migration: file }, 'migration applied');
      } else {
        alreadyApplied += 1;
      }
    }

    return { applied, alreadyApplied };
  } finally {
    client.release();
  }
}

// --- CLI entry: `npm run migrate` (node dist/db/migrate.js) ------------------
const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1] as string).href;

if (invokedDirectly) {
  runMigrations()
    .then(async ({ applied, alreadyApplied }) => {
      if (applied.length === 0) {
        logger.info({ alreadyApplied }, 'migrations up to date; nothing to apply');
      } else {
        logger.info({ applied, alreadyApplied }, 'migrations applied');
      }
      await closePool();
      process.exit(0);
    })
    .catch(async (error: unknown) => {
      logger.fatal(
        { err: error instanceof Error ? { name: error.name, message: error.message } : undefined },
        'migration run failed',
      );
      await closePool().catch(() => {});
      process.exit(1);
    });
}
