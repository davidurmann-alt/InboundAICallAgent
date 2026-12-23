import type { Server } from 'node:http';
import { createApp } from './app.js';
import { env, databaseEnabled, retellKeyRotationStatus } from './config/env.js';
import { logger } from './lib/logger.js';
import { createShutdownHandler } from './lib/shutdown.js';
import { runMigrations } from './db/migrate.js';
import { backfillBrands } from './db/backfillBrands.js';
import { closePool } from './db/pool.js';
import { callRepository } from './repositories/callRepository.js';
import {
  sweepFailedInquiries,
  sweepPendingCrmDeliveries,
} from './services/crmDelivery.service.js';
import { sweepFailedIssues } from './services/issue.service.js';
import { singleFlight } from './lib/singleFlight.js';

/** Handle of the periodic CRM-delivery recovery sweep, cleared on shutdown. */
let crmDeliverySweepTimer: NodeJS.Timeout | undefined;

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function registerProcessHandlers(server: Server): void {
  const shutdown = createShutdownHandler({
    closeServer: () => closeServer(server),
    // Stop the recovery sweep, then release the Postgres pool, during shutdown.
    disconnect: () => {
      if (crmDeliverySweepTimer) {
        clearInterval(crmDeliverySweepTimer);
        crmDeliverySweepTimer = undefined;
      }
      return closePool();
    },
    exit: (code) => process.exit(code),
  });

  const run = (signal: string): void => {
    void shutdown(signal);
  };

  process.on('SIGTERM', () => {
    run('SIGTERM');
  });
  process.on('SIGINT', () => {
    run('SIGINT');
  });

  process.on('unhandledRejection', (reason) => {
    logger.fatal(
      {
        err: reason instanceof Error ? { name: reason.name, message: reason.message } : undefined,
      },
      'unhandled promise rejection',
    );
    run('unhandledRejection');
  });

  process.on('uncaughtException', (error) => {
    logger.fatal({ err: { name: error.name, message: error.message } }, 'uncaught exception');
    run('uncaughtException');
  });
}

async function start(): Promise<void> {
  // Apply database migrations before accepting traffic (idempotent, advisory-locked).
  // Fail loud: a configured-but-unmigratable database should stop the boot rather
  // than silently serve a service that cannot persist. The connection string is
  // never logged.
  if (databaseEnabled) {
    try {
      const { applied } = await runMigrations();
      logger.info(
        { appliedCount: applied.length, ...(applied.length > 0 ? { applied } : {}) },
        'database migrations up to date',
      );
      // Backfill brand for rows created before 0002_brand, using resolveBrand() on
      // the stored inbound number. Idempotent and cheap (only null-brand rows).
      await backfillBrands();
    } catch (error) {
      logger.fatal(
        { err: error instanceof Error ? { name: error.name, message: error.message } : undefined },
        'database migration failed on startup',
      );
      process.exit(1);
    }
  } else {
    logger.warn('DATABASE_URL not set; using in-memory call store (no durable persistence)');
  }

  const app = createApp();

  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        nodeEnv: env.NODE_ENV,
        persistence: databaseEnabled ? 'postgres' : 'memory',
        retellKeyRotation: retellKeyRotationStatus(env),
      },
      'inbound-caller server listening',
    );
  });

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      logger.fatal({ port: env.PORT }, 'port already in use');
    } else {
      logger.fatal({ err: { message: error.message } }, 'HTTP server error');
    }
    process.exit(1);
  });

  startCrmDeliverySweep();
  registerProcessHandlers(server);
}

/**
 * Starts the periodic CRM-delivery recovery sweep. Only runs with a database (the
 * in-memory store is per-process and not shared, so there is nothing durable to
 * recover) and when enabled. Unref'd so it never keeps the process alive, and never
 * throws (the sweep swallows its own errors).
 */
function startCrmDeliverySweep(): void {
  if (!databaseEnabled || !env.CRM_DELIVERY_SWEEP_ENABLED) return;
  // Each sweep is single-flight (Phase 3 B1): a tick that fires while the previous run
  // of the same sweep is still in flight is skipped, never run concurrently.
  const options = {
    olderThanMs: env.CRM_DELIVERY_RETRY_AFTER_MS,
    limit: env.CRM_DELIVERY_SWEEP_BATCH,
  };
  const crmSweep = singleFlight(() =>
    sweepPendingCrmDeliveries(callRepository, { leaseMs: env.CRM_DELIVERY_LEASE_MS }, options),
  );
  // Recover in-call inquiries whose CRM submission failed (finding F2). Independent of
  // the note/call-record completion markers, so an inquiry that failed before the call
  // ever obtained a lead is still re-driven instead of being lost. Idempotent and
  // retry-safe (Guided Boost dedups inquiries), so it never creates a duplicate lead.
  const inquirySweep = singleFlight(() => sweepFailedInquiries(callRepository, {}, options));
  // Durable log_issue redelivery (finding L7). Re-POSTs ONLY definite non-deliveries
  // (the issue endpoint has no idempotency key); uncertain outcomes are never retried —
  // they are reaped to a terminal review-needed state and counted. Never throws.
  const issueSweep = singleFlight(() => sweepFailedIssues(callRepository, {}, options));
  crmDeliverySweepTimer = setInterval(() => {
    void crmSweep();
    void inquirySweep();
    void issueSweep();
  }, env.CRM_DELIVERY_SWEEP_INTERVAL_MS);
  crmDeliverySweepTimer.unref();
  logger.info(
    { intervalMs: env.CRM_DELIVERY_SWEEP_INTERVAL_MS },
    'crm delivery recovery sweep started',
  );
}

void start().catch((error: unknown) => {
  logger.fatal(
    { err: error instanceof Error ? { name: error.name, message: error.message } : undefined },
    'fatal error during startup',
  );
  process.exit(1);
});
