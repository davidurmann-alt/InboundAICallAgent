import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

/**
 * Disposable PostgreSQL for the real-database test harness (`npm run test:pg`).
 *
 * - If `PG_TEST_URL` is set (e.g. a CI service container), it is used — but ONLY if it
 *   points at a local/loopback or explicitly-disposable host, never a managed/production
 *   database (the harness DROPs and re-creates every table).
 * - Otherwise a throwaway PostgreSQL 17 server is started with `embedded-postgres`
 *   (devDependency) on 127.0.0.1, in a fresh OS temp directory OUTSIDE the repository,
 *   non-persistent, and torn down afterwards.
 */

const SAFE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres', 'pgbouncer']);

export function assertDisposable(url: string): void {
  const u = new URL(url);
  if (!SAFE_HOSTS.has(u.hostname)) {
    throw new Error(
      `PG_TEST_URL host "${u.hostname}" is not a local/disposable host; refusing to run destructive tests`,
    );
  }
  if (/neon\.tech|render\.com|amazonaws\.com|pooler/i.test(url)) {
    throw new Error('PG_TEST_URL looks like a managed database; refusing to run destructive tests');
  }
}

type Server = { stop(): Promise<void> };
let server: Server | undefined;
let dataDir: string | undefined;

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const external = process.env['PG_TEST_URL'];
  if (external) {
    assertDisposable(external);
    project.provide('pgUrl', external);
    return async () => {};
  }

  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  dataDir = mkdtempSync(join(tmpdir(), 'inbound-pgtest-'));
  const port = 55_000 + Math.floor(Math.random() * 5_000);
  const pg = new EmbeddedPostgres({
    databaseDir: join(dataDir, 'data'),
    user: 'postgres',
    password: 'local-test-only',
    port,
    persistent: false,
    onLog: () => {},
    onError: () => {},
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('inbound_test');
  server = pg;
  project.provide('pgUrl', `postgres://postgres:local-test-only@127.0.0.1:${String(port)}/inbound_test`);

  return async () => {
    await server?.stop();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    pgUrl: string;
  }
}
