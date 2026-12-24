import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  as,
  backendPid,
  connect,
  later,
  truncateAll,
  unexpectedDrops,
  waitUntilLocked,
  type Worker,
} from './harness.js';

/**
 * Atomic claims under INDEPENDENT PostgreSQL connections (real server, real SQL):
 *   - log_issue delivery ledger (L7 / FIX-6 / FIX-7)
 *   - consultation booking claim (Phase 3 BOOK-2)
 * Each worker owns a dedicated connection (its own backend); the UNMODIFIED repository
 * and services run on it. Lock waits are proven from pg_stat_activity, not timing.
 */

const { runMigrations } = await import('../../db/migrate.js');
const { closePool } = await import('../../db/pool.js');
const { PostgresCallRepository } = await import('../../repositories/postgresCallRepository.js');
const { submitIssue, sweepFailedIssues } = await import('../../services/issue.service.js');
const { fakeGuidedBoostClient } = await import('../helpers.js');
const { GuidedBoostError } = await import('../../integrations/guidedBoost/errors.js');
const domain = await import('../../domain/call.js');
const { issueSignature } = await import('../../lib/issueSignature.js');

const repo = new PostgresCallRepository();
const P = { issue: 'Transfer booking missing', kind: 'existing_booking', urgency: 'urgent' } as const;
const SIG = issueSignature(P.kind, P.urgency, P.issue);
const OK = { ok: true, lead_id: 'L-pg', lead_created: false, alerted: { to: [], cc: [] }, alert_sent: true };
const WORKERS = 8;

/**
 * PG_VIA_POOLER=1: the nightly job runs this file THROUGH PgBouncer in transaction mode (Neon's
 * `-pooler` mode). A client connection then has no dedicated server backend, so the checks that
 * address a specific backend PID (lock-wait proofs via pg_stat_activity, pg_terminate_backend)
 * cannot apply; they run on every push in the direct real-PostgreSQL CI job. The concurrency races
 * (N connections → exactly one winner) are the point of the pooler run and always execute.
 */
const VIA_POOLER = process.env['PG_VIA_POOLER'] === '1';

let admin: Worker;
const workers: Worker[] = [];

beforeAll(async () => {
  await runMigrations();
  admin = await connect();
  for (let i = 0; i < WORKERS; i += 1) workers.push(await connect());
  if (!VIA_POOLER) {
    const pids = new Set(await Promise.all(workers.map(backendPid)));
    expect(pids.size).toBe(WORKERS); // genuinely independent backends
  }
});

afterAll(async () => {
  for (const w of workers) await w.end().catch(() => {});
  await admin.end().catch(() => {});
  await closePool();
});

beforeEach(async () => {
  await truncateAll(admin);
});

afterEach(async () => {
  for (const w of workers) await w.query('ROLLBACK').catch(() => {});
  expect(unexpectedDrops()).toEqual([]);
});

async function ledger(call: string) {
  const r = await admin.query(
    'SELECT status, uncertain, attempts, claimed_at FROM inbound_issue_deliveries WHERE retell_call_id = $1',
    [call],
  );
  return r.rows[0] as { status: string; uncertain: boolean; attempts: number; claimed_at: Date | null };
}

describe.runIf(VIA_POOLER)('pooler mode is real', () => {
  it('connections terminate at PgBouncer, not directly at PostgreSQL', async () => {
    const clientPort = Number(new URL(process.env['PG_TEST_URL'] ?? '').port);
    const r = await admin.query<{ port: number }>('SELECT inet_server_port() AS port');
    expect(clientPort).toBeGreaterThan(0);
    expect(r.rows[0]?.port).not.toBe(clientPort); // the server listens elsewhere: a proxy is in the path
  });
});

describe('issue ledger — only one worker can claim', () => {
  it('fresh row: 8 connections × 40 rounds → exactly one claim per round', async () => {
    for (let round = 0; round < 40; round += 1) {
      const call = `race_${String(round)}`;
      const results = await Promise.all(
        workers.map((w) => as(w, () => repo.claimIssueDelivery(call, SIG, 60_000, P))),
      );
      expect(results.filter((r) => r.claimed)).toHaveLength(1);
      expect((await ledger(call)).attempts).toBe(1);
    }
  });

  it('definitely-failed row: 8 connections × 40 reclaim rounds → exactly one winner', async () => {
    for (let round = 0; round < 40; round += 1) {
      const call = `reclaim_${String(round)}`;
      await as(workers[0]!, () => repo.claimIssueDelivery(call, SIG, 60_000, P));
      await as(workers[0]!, () => repo.abandonIssueDelivery(call, SIG));
      const results = await Promise.all(
        workers.map((w) => as(w, () => repo.claimIssueDelivery(call, SIG, 60_000, P))),
      );
      expect(results.filter((r) => r.claimed)).toHaveLength(1);
      expect(await ledger(call)).toMatchObject({ status: 'claimed', attempts: 2 });
    }
  });

  it.skipIf(VIA_POOLER)('proof of serialisation: B blocks on A\u2019s uncommitted claim (Lock wait), stands down on COMMIT', async () => {
    const [A, B] = [workers[0]!, workers[1]!];
    const bPid = await backendPid(B); // read BEFORE B blocks: a pg.Client runs one query at a time
    await A.query('BEGIN');
    expect(await as(A, () => repo.claimIssueDelivery('lockA', SIG, 60_000, P))).toEqual({ claimed: true });
    const pending = as(B, () => repo.claimIssueDelivery('lockA', SIG, 60_000, P));
    await waitUntilLocked(admin, bPid);
    await A.query('COMMIT');
    expect(await pending).toEqual({ claimed: false, refusal: 'in_flight' });
  });

  it.skipIf(VIA_POOLER)('claimer\u2019s backend killed mid-transaction → its claim aborts and the waiter claims cleanly', async () => {
    const victim = await connect(undefined, true);
    const victimPid = await backendPid(victim);
    const B = workers[1]!;
    const bPid = await backendPid(B);
    await victim.query('BEGIN');
    await as(victim, () => repo.claimIssueDelivery('killA', SIG, 60_000, P));
    const pending = as(B, () => repo.claimIssueDelivery('killA', SIG, 60_000, P));
    await waitUntilLocked(admin, bPid);
    const killed = await admin.query<{ ok: boolean }>('SELECT pg_terminate_backend($1) AS ok', [victimPid]);
    expect(killed.rows[0]!.ok).toBe(true);
    expect(await pending).toEqual({ claimed: true });
    expect((await ledger('killA')).attempts).toBe(1);
  });
});

describe('issue ledger — no concurrent double-send, no uncertain re-send', () => {
  beforeEach(async () => {
    await repo.createOrGetInbound({ retellCallId: 'send', callerNumber: '+15551230055' });
  });
  const slow = (ms: number) =>
    vi.fn().mockImplementation(() => new Promise((res) => setTimeout(() => res(OK), ms)));

  it('8 workers run submitIssue at once → exactly ONE Guided Boost POST', async () => {
    const post = slow(300);
    const client = fakeGuidedBoostClient({ submitInboundIssue: post });
    await Promise.all(workers.map((w) => as(w, () => submitIssue('send', repo, P, { client }))));
    expect(post).toHaveBeenCalledTimes(1);
    expect((await ledger('send')).status).toBe('sent');
  });

  it('2 sweeps + an in-call retry on separate connections → exactly ONE POST', async () => {
    const reject = vi.fn().mockRejectedValue(new GuidedBoostError('client', 'bad', { status: 400 }));
    await as(workers[0]!, () =>
      submitIssue('send', repo, P, { client: fakeGuidedBoostClient({ submitInboundIssue: reject }) }),
    );
    const post = slow(300);
    const client = fakeGuidedBoostClient({ submitInboundIssue: post });
    const now = later();
    await Promise.all([
      as(workers[1]!, () => sweepFailedIssues(repo, { client }, { now })),
      as(workers[2]!, () => sweepFailedIssues(repo, { client }, { now })),
      as(workers[3]!, () => submitIssue('send', repo, P, { client, now })),
    ]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('after an in-call timeout, 7 concurrent same-call retries send NOTHING', async () => {
    const t = vi.fn().mockRejectedValue(new GuidedBoostError('network', 'timed out'));
    await as(workers[0]!, () =>
      submitIssue('send', repo, P, { client: fakeGuidedBoostClient({ submitInboundIssue: t }) }),
    );
    const post = vi.fn().mockResolvedValue(OK);
    const client = fakeGuidedBoostClient({ submitInboundIssue: post });
    const results = await Promise.all(
      workers.slice(1).map((w) => as(w, () => submitIssue('send', repo, P, { client }))),
    );
    expect(post).not.toHaveBeenCalled();
    expect(results.every((r) => r.outcome === 'uncertain')).toBe(true);
  });
});

describe('issue ledger — leases', () => {
  it('a LIVE claim is refused to 7 claimers, the sweep and the reaper; row untouched', async () => {
    const t0 = Date.now();
    await as(workers[0]!, () => repo.claimIssueDelivery('live', SIG, 60_000, P, t0));
    const before = await ledger('live');
    const results = await Promise.all(
      workers.slice(1).map((w) => as(w, () => repo.claimIssueDelivery('live', SIG, 60_000, P, t0 + 30_000))),
    );
    expect(results.every((r) => !r.claimed && r.refusal === 'in_flight')).toBe(true);
    const post = vi.fn();
    const sweep = await as(workers[1]!, () =>
      sweepFailedIssues(repo, { client: fakeGuidedBoostClient({ submitInboundIssue: post }) }, { now: t0 + 30_000 }),
    );
    expect(sweep).toMatchObject({ reaped: 0, attempted: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(await ledger('live')).toEqual(before);
  });

  it.skipIf(VIA_POOLER)('a CRASHED claim (backend died after commit) → all later claimers refused; row → uncertain', async () => {
    const crashed = await connect(undefined, true);
    const t0 = Date.now();
    await as(crashed, () => repo.claimIssueDelivery('crash', SIG, 60_000, P, t0));
    await admin.query('SELECT pg_terminate_backend($1)', [await backendPid(crashed)]);
    const results = await Promise.all(
      workers.map((w) => as(w, () => repo.claimIssueDelivery('crash', SIG, 60_000, P, t0 + 61_000))),
    );
    expect(results.every((r) => !r.claimed && r.refusal === 'uncertain')).toBe(true);
    expect(await ledger('crash')).toMatchObject({ status: 'uncertain', uncertain: true, attempts: 1 });
  });

  it('untouched stale claims are reaped exactly once across 8 concurrent reapers', async () => {
    const t0 = Date.now() - domain.ISSUE_STALE_CLAIM_MS - 5_000;
    for (let i = 0; i < 5; i += 1) {
      await as(workers[0]!, () => repo.claimIssueDelivery(`stale_${String(i)}`, SIG, 60_000, P, t0));
    }
    const reaped = await Promise.all(
      workers.map((w) => as(w, () => repo.reapStaleIssueClaims(domain.ISSUE_STALE_CLAIM_MS))),
    );
    expect(reaped.reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('definite rejections: one winner per round, stops at exactly the attempt cap', async () => {
    const max = domain.ISSUE_REDELIVERY_MAX_ATTEMPTS;
    await as(workers[0]!, () => repo.claimIssueDelivery('bounded', SIG, 60_000, P));
    await as(workers[0]!, () => repo.abandonIssueDelivery('bounded', SIG));
    let wins = 1;
    for (let round = 0; round < max + 2; round += 1) {
      const results = await Promise.all(
        workers.map((w) => as(w, () => repo.claimIssueDelivery('bounded', SIG, 60_000, P))),
      );
      const winners = results.filter((r) => r.claimed);
      expect(winners.length).toBeLessThanOrEqual(1);
      if (winners.length === 1) {
        wins += 1;
        await as(workers[0]!, () => repo.abandonIssueDelivery('bounded', SIG));
      } else {
        expect(results.every((r) => !r.claimed && r.refusal === 'exhausted')).toBe(true);
      }
    }
    expect(wins).toBe(max);
  });
});

describe('BOOK-2 — consultation booking claim on real PostgreSQL', () => {
  it('8 connections × 40 rounds race claimBooking → exactly ONE winner per round', async () => {
    for (let round = 0; round < 40; round += 1) {
      const call = `book_${String(round)}`;
      await repo.createOrGetInbound({ retellCallId: call });
      const results = await Promise.all(workers.map((w) => as(w, () => repo.claimBooking(call))));
      expect(results.filter(Boolean)).toHaveLength(1);
      const row = await admin.query<{ booking_status: string }>(
        'SELECT booking_status FROM inbound_calls WHERE retell_call_id = $1',
        [call],
      );
      expect(row.rows[0]!.booking_status).toBe('ATTEMPTED');
    }
  });

  it('ATTEMPTED (in flight / uncertain) and CONFIRMED are never re-claimable; FAILED is, exactly once', async () => {
    await repo.createOrGetInbound({ retellCallId: 'bk' });
    expect(await repo.claimBooking('bk')).toBe(true);
    const again = await Promise.all(workers.map((w) => as(w, () => repo.claimBooking('bk'))));
    expect(again.some(Boolean)).toBe(false); // ATTEMPTED holds

    await admin.query("UPDATE inbound_calls SET booking_status = 'FAILED' WHERE retell_call_id = 'bk'");
    const retry = await Promise.all(workers.map((w) => as(w, () => repo.claimBooking('bk'))));
    expect(retry.filter(Boolean)).toHaveLength(1); // a definite failure is retryable once

    await admin.query("UPDATE inbound_calls SET booking_status = 'CONFIRMED' WHERE retell_call_id = 'bk'");
    const after = await Promise.all(workers.map((w) => as(w, () => repo.claimBooking('bk'))));
    expect(after.some(Boolean)).toBe(false);
  });

  it.skipIf(VIA_POOLER)('proof of serialisation: B\u2019s claim waits on A\u2019s uncommitted claim, then loses', async () => {
    await repo.createOrGetInbound({ retellCallId: 'bkLock' });
    const [A, B] = [workers[0]!, workers[1]!];
    const bPid = await backendPid(B);
    await A.query('BEGIN');
    expect(await as(A, () => repo.claimBooking('bkLock'))).toBe(true);
    const pending = as(B, () => repo.claimBooking('bkLock'));
    await waitUntilLocked(admin, bPid);
    await A.query('COMMIT');
    expect(await pending).toBe(false);
  });
});

describe('BOOK-2 end-to-end — real tool path, real PostgreSQL, independent connections', () => {
  it('8 workers invoke book_consultation for one call at once → exactly ONE appointment POST', async () => {
    const { processToolRequest } = await import('../../services/inboundTools.service.js');
    const { TOOL } = await import('../../integrations/retell/functionSchemas.js');
    const { signedPayload, TEST_API_KEY } = await import('../helpers.js');
    const SLOT = '2026-11-20T09:30:00.000Z';
    await repo.createOrGetInbound({ retellCallId: 'e2e_book', callerNumber: '+12318310814' });
    await repo.update('e2e_book', { leadId: 'L1' });
    const bookTeamAppointment = vi.fn().mockImplementation(
      () =>
        new Promise((res) =>
          setTimeout(
            () => res({ appointmentId: 'A1', status: 'booked', agentName: 'Grace', startsAt: SLOT }),
            300,
          ),
        ),
    );
    const client = fakeGuidedBoostClient({
      getTeamSlots: vi.fn().mockResolvedValue({ slots: [{ starts_at: SLOT }], mode: 'pool' }),
      bookTeamAppointment,
    });
    const invoke = () => {
      const { rawBody, signature } = signedPayload(
        {
          call: { call_id: 'e2e_book', from_number: '+12318310814' },
          name: TOOL.BOOK_CONSULTATION,
          args: { confirmed: true, starts_at: SLOT, meeting_type: 'phone', timezone: 'Asia/Kolkata' },
        },
        TEST_API_KEY,
      );
      return processToolRequest({ rawBody, signature, apiKey: TEST_API_KEY, repo, client });
    };

    await Promise.all(workers.map((w) => as(w, invoke)));

    expect(bookTeamAppointment).toHaveBeenCalledTimes(1);
    const row = await admin.query<{ booking_status: string; appointment_id: string }>(
      'SELECT booking_status, appointment_id FROM inbound_calls WHERE retell_call_id = $1',
      ['e2e_book'],
    );
    expect(row.rows[0]).toMatchObject({ booking_status: 'CONFIRMED', appointment_id: 'A1' });
  });
});
