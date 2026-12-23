import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';

/**
 * Per-request database timing (PERF-4: separate request latency from DB time).
 *
 * Accumulates, for the current HTTP request only, how many database round trips
 * the request made and the total client-observed milliseconds spent in them
 * (network RTT to the database included — exactly the cross-region cost). The
 * access log's completion line carries `dbQueries` and `dbMs` next to pino-http's
 * own `responseTime`, so `responseTime - dbMs` is the non-DB remainder.
 *
 * Privacy: only a COUNT and a DURATION are recorded — never SQL text, parameters,
 * rows, table names or anything derived from them.
 *
 * Work outside a request (background sweeps, boot) has no store and is ignored.
 */

export interface DbTiming {
  queries: number;
  ms: number;
}

const storage = new AsyncLocalStorage<DbTiming>();

/** Adds one round trip to the CURRENT request's totals (no-op outside a request). */
export function recordDbQuery(elapsedMs: number, timing: DbTiming | undefined = storage.getStore()): void {
  if (!timing || !Number.isFinite(elapsedMs) || elapsedMs < 0) return;
  timing.queries += 1;
  timing.ms += elapsedMs;
}

/**
 * Times one database operation against the request that STARTED it. The store is
 * captured before awaiting, so the duration is attributed to the caller even if
 * the driver resumes in another context.
 */
export async function timeDbQuery<T>(run: () => Promise<T>): Promise<T> {
  const timing = storage.getStore();
  if (!timing) return run();
  const start = performance.now();
  try {
    return await run();
  } finally {
    recordDbQuery(performance.now() - start, timing);
  }
}

/** Runs `fn` with a fresh timing store (tests and the middleware). */
export function withDbTiming<T>(timing: DbTiming, fn: () => T): T {
  return storage.run(timing, fn);
}

const LOCALS_KEY = 'dbTiming';

/** Express middleware: opens the per-request store. Mount before the routes. */
export const dbTimingMiddleware: RequestHandler = (_req, res, next) => {
  const timing: DbTiming = { queries: 0, ms: 0 };
  (res.locals as Record<string, unknown>)[LOCALS_KEY] = timing;
  storage.run(timing, () => {
    next();
  });
};

/** Log fields for the completion line; empty when the request had no store. */
export function dbTimingLogFields(res: unknown): { dbQueries?: number; dbMs?: number } {
  const locals = (res as { locals?: Record<string, unknown> } | undefined)?.locals;
  const timing = locals?.[LOCALS_KEY] as DbTiming | undefined;
  if (!timing) return {};
  return { dbQueries: timing.queries, dbMs: Math.round(timing.ms * 10) / 10 };
}
