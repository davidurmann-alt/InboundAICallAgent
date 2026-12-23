import type { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { inject } from 'vitest';

/**
 * Helpers for the real-PostgreSQL harness. Each `Worker` owns ONE dedicated `pg.Client`
 * (its own Postgres backend), and `as(worker, fn)` runs the real app code on it.
 */

export type Worker = pg.Client;

export function pgUrl(): string {
  return inject('pgUrl');
}

const connectionErrors: string[] = [];

/** Opens a dedicated connection. `expectDrop` marks one a test will terminate on purpose. */
export async function connect(url = pgUrl(), expectDrop = false): Promise<Worker> {
  const c = new pg.Client({ connectionString: url });
  c.on('error', (e: Error) => {
    if (!expectDrop) connectionErrors.push(e.message);
  });
  await c.connect();
  return c;
}

/** Unexpected connection drops recorded so far (should stay empty). */
export function unexpectedDrops(): readonly string[] {
  return connectionErrors;
}

export async function backendPid(c: Worker): Promise<number> {
  const r = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return r.rows[0]!.pid;
}

/** Runs `fn` with the app's getPool() routed to `target` (a client or pool). */
export function as<T>(target: unknown, fn: () => Promise<T>): Promise<T> {
  const route = (globalThis as { __pgRoute?: AsyncLocalStorage<unknown> }).__pgRoute;
  if (!route) throw new Error('pg harness setup did not run');
  return route.run(target, fn);
}

/** Polls pg_stat_activity until `pid` is blocked on a heavyweight lock (proof, not timing). */
export async function waitUntilLocked(admin: Worker, pid: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const r = await admin.query<{ wait_event_type: string | null }>(
      'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
      [pid],
    );
    if (r.rows[0]?.wait_event_type === 'Lock') return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`backend ${String(pid)} never blocked on a lock`);
}

/** Wipes app data between tests (schema stays). */
export async function truncateAll(admin: Worker): Promise<void> {
  await admin.query("SET lock_timeout = '10s'");
  await admin.query(
    'TRUNCATE inbound_issue_deliveries, call_events, processed_events, inbound_calls CASCADE',
  );
}

/** A later instant at which every row written in a test is "idle" (>= 60s old). */
export const later = (): number => Date.now() + 10 * 60_000;
