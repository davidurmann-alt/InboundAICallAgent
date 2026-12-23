import pg from 'pg';
import { requireDatabaseUrl } from '../config/env.js';
import { timeDbQuery } from '../lib/dbTiming.js';

/**
 * Lazily-created Postgres connection pool.
 *
 * The pool is built on first use (not at import), so the HTTP server and health
 * probes boot even when DATABASE_URL is absent. The connection string is a secret
 * (it contains the password) and is NEVER logged — only generic, value-free
 * messages are emitted elsewhere.
 *
 * Neon (and most managed Postgres) require TLS. We enable it whenever the URL
 * targets a managed host or explicitly asks for it; `rejectUnauthorized: false`
 * avoids CA-chain friction on the platform while still encrypting the connection.
 */

const { Pool } = pg;

let pool: pg.Pool | null = null;

function needsSsl(url: string): boolean {
  return /sslmode=require|sslmode=verify|neon\.tech|render\.com|amazonaws\.com|\.pooler\./i.test(
    url,
  );
}

/** Returns the shared pool, creating it on first call. Throws if DATABASE_URL is unset. */
export function getPool(): pg.Pool {
  if (pool) return pool;

  const connectionString = requireDatabaseUrl();
  pool = new Pool({
    connectionString,
    ...(needsSsl(connectionString) ? { ssl: { rejectUnauthorized: false } } : {}),
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  // A pool-level error (e.g. an idle client dropped by the server) must never
  // crash the process. Log the error name only — never the connection string.
  pool.on('error', () => {
    // Swallowed deliberately; individual queries surface their own failures.
  });

  instrumentPool(pool);
  return pool;
}

const isCallback = (args: unknown[]): boolean => typeof args[args.length - 1] === 'function';

/**
 * PERF-4: attribute DB round trips to the HTTP request that issued them.
 *
 * Timed at the CALLER (`pool.query`, and `client.query` on a client the app
 * checked out with `await pool.connect()`), never inside pg-pool's internals:
 * pg-pool runs a queued acquire in the RELEASING request's async context, so
 * timing there would misattribute under contention. Callback-style calls (used
 * only internally by pg-pool, e.g. `pool.query` -> `connect(cb)`) pass through
 * untouched, so nothing is counted twice. Durations only — never SQL or params.
 */
export function instrumentPool(target: pg.Pool): void {
  const rawQuery = target.query.bind(target) as (...args: unknown[]) => unknown;
  target.query = ((...args: unknown[]) =>
    isCallback(args)
      ? rawQuery(...args)
      : timeDbQuery(() => rawQuery(...args) as Promise<unknown>)) as typeof target.query;

  const rawConnect = target.connect.bind(target) as (...args: unknown[]) => unknown;
  target.connect = ((...args: unknown[]) => {
    if (args.length > 0) return rawConnect(...args);
    return (rawConnect() as Promise<pg.PoolClient>).then(instrumentCheckout);
  }) as typeof target.connect;
}

/**
 * Times `client.query` for ONE app checkout. The wrapper is an own property that
 * shadows the prototype method and is removed on release, so when pg-pool later
 * reuses this client internally (e.g. for `pool.query`) it is not timed twice.
 */
function instrumentCheckout(client: pg.PoolClient): pg.PoolClient {
  const protoQuery = Object.getPrototypeOf(client) as { query: (...args: unknown[]) => unknown };
  const rawRelease = client.release.bind(client);
  client.query = ((...args: unknown[]) =>
    isCallback(args)
      ? protoQuery.query.apply(client, args)
      : timeDbQuery(
          () => protoQuery.query.apply(client, args) as Promise<unknown>,
        )) as typeof client.query;
  // pg-pool assigns a fresh `client.release` on every acquire, so restoring the
  // bound original here is enough.
  client.release = (...releaseArgs: Parameters<pg.PoolClient['release']>) => {
    delete (client as { query?: unknown }).query;
    client.release = rawRelease;
    rawRelease(...releaseArgs);
  };
  return client;
}

/** Closes the pool if it was created. Safe to call when it never was. */
export async function closePool(): Promise<void> {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end();
}

/** True once the pool has been created (used only for diagnostics). */
export function poolCreated(): boolean {
  return pool !== null;
}
