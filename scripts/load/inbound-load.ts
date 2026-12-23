/**
 * Controlled load test for the inbound service (Phase 3 Stage D). LOCAL ONLY.
 *
 *   npx tsx scripts/load/inbound-load.ts            # default ramp, GB latency 150ms
 *   GB_LATENCY_MS=2000 npx tsx scripts/load/inbound-load.ts   # degraded CRM
 *
 * - A throwaway PostgreSQL 17 (embedded-postgres) in an OS temp dir; real migrations.
 * - The REAL Express app (createApp) on 127.0.0.1, driven with correctly-signed Retell
 *   webhooks and tool calls, simulating N concurrent inbound calls end-to-end.
 * - Guided Boost is FAKED IN-PROCESS: `fetch` is replaced so every request to the
 *   configured GB host (`https://gb.loadtest.invalid` — `.invalid` never resolves) gets
 *   a canned response after an injected latency; ANY other outbound request throws.
 *   Nothing can reach a real CRM, Retell, or customer.
 *
 * Measures per-step latency (p50/p95/p99), throughput, errors, DB lock contention
 * (sampled from pg_stat_activity), and process memory.
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const API_KEY = 'loadtest-retell-key';
const GB_HOST = 'https://gb.loadtest.invalid';
const GB_LATENCY_MS = Number(process.env['GB_LATENCY_MS'] ?? 150);
const LEVELS = (process.env['LEVELS'] ?? '1,5,10,25,50,100').split(',').map(Number);
const CALLS_PER_LEVEL_FACTOR = Number(process.env['CALLS_FACTOR'] ?? 4);
const SLOT = '2027-03-10T09:30:00.000Z';

// ---------------------------------------------------------------------------
// 1. Disposable database (before importing the app: env is read at import time)
// ---------------------------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'inbound-load-'));
const port = 56_000 + Math.floor(Math.random() * 3_000);
const pgServer = new EmbeddedPostgres({
  databaseDir: join(dataDir, 'data'),
  user: 'postgres',
  password: 'local-load-only',
  port,
  persistent: false,
  onLog: () => {},
  onError: () => {},
});
await pgServer.initialise();
await pgServer.start();
await pgServer.createDatabase('inbound_load');
const DB_URL = `postgres://postgres:local-load-only@127.0.0.1:${String(port)}/inbound_load`;

Object.assign(process.env, {
  NODE_ENV: 'production',
  LOG_LEVEL: 'silent',
  DATABASE_URL: DB_URL,
  RETELL_API_KEY: API_KEY,
  GUIDED_BOOST_API_KEY: 'loadtest-gb-key',
  GUIDED_BOOST_BASE_URL: GB_HOST,
  GUIDED_BOOST_AGENT_EMAIL: 'loadtest@example.invalid',
  GUIDED_BOOST_AGENT_NAME: 'Load Test',
  CRM_DELIVERY_SWEEP_ENABLED: 'false',
});

// ---------------------------------------------------------------------------
// 2. In-process fake Guided Boost (no network). Anything else is refused.
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch.bind(globalThis);
let gbCalls = 0;
const jitter = (): number => GB_LATENCY_MS * (0.8 + Math.random() * 0.4);
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init); // our own app
  if (!url.startsWith(GB_HOST)) throw new Error(`load test refused outbound request to ${url}`);
  gbCalls += 1;
  await new Promise((r) => setTimeout(r, jitter()));
  const path = new URL(url).pathname;
  const body: Record<string, unknown> =
    typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
  if (path === '/api/caller/inbound/identify') {
    const phone = typeof body['phone'] === 'string' ? body['phone'] : '';
    const known = phone.endsWith('1') || phone.endsWith('2'); // ~20% existing guests
    return json({
      known,
      verified_by_phone: known,
      has_booking: false,
      person_key: known ? `phone:${phone}` : null,
      name: known ? 'Guest' : null,
      owner: known ? { name: 'Grace', email: 'grace@example.invalid' } : null,
      lead: known ? { lead_id: `L-${phone.slice(-6)}`, status: 'Open' } : null,
    });
  }
  if (path === '/api/caller/inbound/inquiries') {
    return json({ ok: true, lead_id: `NL-${String(gbCalls)}`, created: true, known_person: false });
  }
  if (path === '/api/caller/inbound/issues') {
    return json({ ok: true, lead_id: null, lead_created: false, alerted: { to: [], cc: [] }, alert_sent: true });
  }
  if (path === '/api/caller/inbound/calls') return json({ ok: true, call_id: 'c', created: true });
  if (/\/team-slots$/.test(path)) {
    return json({ slots: [{ starts_at: SLOT, agent_name: 'Grace' }], decision: { mode: 'pool' } });
  }
  if (path === '/api/crm/appointments/team') {
    return json({ appointment: { id: `A-${String(gbCalls)}`, starts_at: SLOT, status: 'booked', agent_name: 'Grace' } });
  }
  if (/\/notes$/.test(path)) return new Response('', { status: 201 });
  return json({ error: `unhandled fake path ${path}` }, 404);
});

// ---------------------------------------------------------------------------
// 3. The real app
// ---------------------------------------------------------------------------
const { runMigrations } = await import('../../src/db/migrate.js');
const { closePool } = await import('../../src/db/pool.js');
const { createApp } = await import('../../src/app.js');
await runMigrations();
const server = createApp().listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const BASE = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

const sign = (raw: string): string => {
  const ts = Date.now();
  return `v=${String(ts)},d=${createHmac('sha256', API_KEY).update(raw + String(ts)).digest('hex')}`;
};

type Step = 'call_started' | 'identify' | 'submit_inquiry' | 'log_issue' | 'book' | 'call_ended' | 'call_analyzed';
interface Sample {
  step: Step;
  ms: number;
  ok: boolean;
}

async function post(path: string, payload: unknown, step: Step, samples: Sample[]): Promise<void> {
  const raw = JSON.stringify(payload);
  const t0 = performance.now();
  let ok = false;
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-retell-signature': sign(raw) },
      body: raw,
    });
    const text = await res.text();
    ok = res.status < 300 && !/"error"/.test(text);
  } catch {
    ok = false;
  }
  samples.push({ step, ms: performance.now() - t0, ok });
}

/** One inbound call, end to end. Scenario by index: 50% inquiry, 25% issue, 25% booking. */
async function oneCall(n: number, samples: Sample[]): Promise<void> {
  const callId = `load_${String(n)}_${String(Date.now())}`;
  const from = `+1415555${String(1000 + (n % 9000)).padStart(4, '0')}`;
  const call = { call_id: callId, from_number: from, to_number: '+12318310814', direction: 'inbound' };
  const tool = (name: string, args: Record<string, unknown>, step: Step) =>
    post('/webhooks/retell/functions', { call, name, args }, step, samples);

  await post('/webhooks/retell', { event: 'call_started', call: { ...call, start_timestamp: Date.now() } }, 'call_started', samples);
  await tool('identify_caller', {}, 'identify');
  const kind = n % 4;
  if (kind === 0 || kind === 1) {
    await tool('submit_inquiry', { name: 'Load Test', destination: 'Patagonia', travel_dates: 'March', travelers: '2' }, 'submit_inquiry');
  } else if (kind === 2) {
    await tool('log_issue', { issue: `Load issue ${String(n)}`, kind: 'question', urgency: 'normal' }, 'log_issue');
  } else {
    await tool('submit_inquiry', { name: 'Load Test', destination: 'Everest' }, 'submit_inquiry');
    await tool('book_consultation', { confirmed: true, starts_at: SLOT, meeting_type: 'phone', timezone: 'Asia/Kolkata' }, 'book');
  }
  await post('/webhooks/retell', { event: 'call_ended', call: { ...call, end_timestamp: Date.now(), duration_ms: 90_000 } }, 'call_ended', samples);
  await post(
    '/webhooks/retell',
    { event: 'call_analyzed', call: { ...call, transcript: 'Agent: hi. Caller: hello.', call_analysis: { call_summary: 'Load call', call_successful: true } } },
    'call_analyzed',
    samples,
  );
}

const pct = (sorted: number[], p: number): number =>
  sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;

const monitor = new pg.Client({ connectionString: DB_URL });
await monitor.connect();

const results: unknown[] = [];
for (const level of LEVELS) {
  const totalCalls = level * CALLS_PER_LEVEL_FACTOR;
  const samples: Sample[] = [];
  let maxLockWaiters = 0;
  let lockWaitSamples = 0;
  let maxActive = 0;
  let rssMax = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const r = await monitor.query<{ waiting: number; active: number }>(
        `SELECT count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS waiting,
                count(*) FILTER (WHERE state = 'active')::int AS active
           FROM pg_stat_activity WHERE datname = 'inbound_load' AND pid <> pg_backend_pid()`,
      );
      const row = r.rows[0]!;
      maxLockWaiters = Math.max(maxLockWaiters, row.waiting);
      if (row.waiting > 0) lockWaitSamples += 1;
      maxActive = Math.max(maxActive, row.active);
      rssMax = Math.max(rssMax, process.memoryUsage().rss);
      await new Promise((r2) => setTimeout(r2, 50));
    }
  })();

  const xact = async (): Promise<number> =>
    (await monitor.query<{ n: string }>(
      "SELECT xact_commit::text AS n FROM pg_stat_database WHERE datname = 'inbound_load'",
    )).rows[0]!.n as unknown as number;
  const xactBefore = Number(await xact());
  const gbBefore = gbCalls;
  const t0 = performance.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: level }, async () => {
      while (next < totalCalls) {
        const n = next++;
        await oneCall(n + level * 100_000, samples);
      }
    }),
  );
  const elapsed = (performance.now() - t0) / 1000;
  sampling = false;
  await sampler;

  const byStep: Record<string, { n: number; p50: number; p95: number; p99: number; max: number; errors: number }> = {};
  for (const step of new Set(samples.map((s) => s.step))) {
    const xs = samples.filter((s) => s.step === step);
    const ms = xs.map((s) => s.ms).sort((a, b) => a - b);
    byStep[step] = {
      n: xs.length,
      p50: Math.round(pct(ms, 50)),
      p95: Math.round(pct(ms, 95)),
      p99: Math.round(pct(ms, 99)),
      max: Math.round(ms.at(-1) ?? 0),
      errors: xs.filter((s) => !s.ok).length,
    };
  }
  const all = samples.map((s) => s.ms).sort((a, b) => a - b);
  const summary = {
    concurrentCalls: level,
    calls: totalCalls,
    requests: samples.length,
    seconds: Number(elapsed.toFixed(2)),
    callsPerSec: Number((totalCalls / elapsed).toFixed(2)),
    reqPerSec: Number((samples.length / elapsed).toFixed(1)),
    errors: samples.filter((s) => !s.ok).length,
    p50: Math.round(pct(all, 50)),
    p95: Math.round(pct(all, 95)),
    p99: Math.round(pct(all, 99)),
    gbCalls: gbCalls - gbBefore,
    // Committed DB transactions per simulated call (each autocommit statement = 1),
    // including the sampler's own ~20 queries/s — read as an upper bound.
    dbTransactionsPerCall: Math.round((Number(await xact()) - xactBefore) / totalCalls),
    db: { maxActiveBackends: maxActive, maxLockWaiters, samplesWithLockWaiters: lockWaitSamples },
    rssMaxMb: Math.round(rssMax / 1_048_576),
    byStep,
  };
  results.push(summary);
  process.stdout.write(
    `level=${String(level)} calls=${String(totalCalls)} ${String(summary.callsPerSec)} calls/s ` +
      `p50=${String(summary.p50)} p95=${String(summary.p95)} p99=${String(summary.p99)}ms ` +
      `errors=${String(summary.errors)} lockWaitMax=${String(maxLockWaiters)} rss=${String(summary.rssMaxMb)}MB\n`,
  );
}

const out = process.env['LOAD_OUT'];
if (out) writeFileSync(out, JSON.stringify({ gbLatencyMs: GB_LATENCY_MS, results }, null, 2));

await monitor.end();
server.close();
await closePool();
await pgServer.stop();
rmSync(dataDir, { recursive: true, force: true });
globalThis.fetch = realFetch;
