import { beforeEach, describe, expect, it, vi } from 'vitest';
import { submitIssue, sweepFailedIssues, type SubmitIssueParams } from './issue.service.js';
import {
  createInMemoryCallRepository,
  type CallRepository,
} from '../repositories/callRepository.js';
import { fakeGuidedBoostClient } from '../testing/helpers.js';
import { GuidedBoostError } from '../integrations/guidedBoost/errors.js';
import {
  ISSUE_REDELIVERY_MAX_AGE_MS,
  ISSUE_REDELIVERY_MAX_ATTEMPTS,
  ISSUE_STALE_CLAIM_MS,
  LifecycleEvent,
} from '../domain/call.js';
import { issueSignature } from '../lib/issueSignature.js';

/**
 * Durable log_issue redelivery (finding L7).
 *
 * Guided Boost's issue endpoint has NO idempotency key, so these tests pin the rule:
 * only a delivery whose every attempt was a DEFINITE non-delivery is ever re-POSTed by
 * the sweep; anything with an UNCERTAIN outcome (timeout / 5xx / unreadable body /
 * crashed in-flight POST) is never auto-retried and is surfaced for review instead.
 *
 * The in-memory ledger stands in for the durable `inbound_issue_deliveries` table: it
 * outlives the in-call `submitIssue` invocation, which is what a process restart or the
 * end of the call removes. The sweep rebuilds every request from the persisted ledger
 * payload + the call record — never from in-call memory.
 */

const CALL = 'call_l7';
const ISSUE: SubmitIssueParams = {
  issue: 'My transfer booking reference is not showing up.',
  kind: 'existing_booking',
  urgency: 'urgent',
};

const OK = {
  ok: true,
  lead_id: 'L-77',
  lead_created: false,
  owner: { name: 'Agent A', email: 'a@example.test' },
  alerted: { to: ['a@example.test'], cc: [] },
  alert_sent: true,
};

const definite = (): GuidedBoostError =>
  new GuidedBoostError('client', 'bad request', { status: 400 });
const timeout = (): GuidedBoostError => new GuidedBoostError('network', 'request timed out');
const serverError = (): GuidedBoostError =>
  new GuidedBoostError('server', 'upstream 503', { status: 503 });

/** A fake client whose submitInboundIssue is a standalone spy. */
function client(submit: ReturnType<typeof vi.fn>): ReturnType<typeof fakeGuidedBoostClient> {
  return fakeGuidedBoostClient({ submitInboundIssue: submit });
}

/** A `now` far enough ahead that any row written in the test is idle (>= olderThanMs). */
const later = (): number => Date.now() + 10 * 60_000;

async function events(repo: CallRepository): Promise<string[]> {
  return (await repo.getByRetellCallId(CALL))?.lifecycle.map((e) => e.event) ?? [];
}

describe('L7 — durable redelivery of DEFINITE failures', () => {
  let repo: CallRepository;

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: CALL, callerNumber: '+15551230077' });
  });

  it('recovers after the call/process is gone: rebuilds the request from the persisted payload', async () => {
    // In-call attempt is rejected (definite non-delivery) — the escalation is not in GB.
    const inCall = vi.fn().mockRejectedValue(definite());
    expect((await submitIssue(CALL, repo, ISSUE, { client: client(inCall) })).outcome).toBe(
      'failed',
    );

    // "Restart": a brand-new client, and the sweep receives NO in-call params — only the
    // ledger + call record survive.
    const fresh = vi.fn().mockResolvedValue(OK);
    const result = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(result).toMatchObject({ attempted: 1, delivered: 1, needsReview: 0 });
    expect(fresh).toHaveBeenCalledTimes(1);
    const body = fresh.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body).toMatchObject({
      issue: ISSUE.issue,
      kind: ISSUE.kind,
      urgency: ISSUE.urgency,
      callId: CALL,
      phone: '+15551230077',
    });
    const record = await repo.getByRetellCallId(CALL);
    expect(record?.leadId).toBe('L-77'); // GB's lead adopted, exactly as in-call
    expect(await events(repo)).toContain(LifecycleEvent.ISSUE_REDELIVERY_ATTEMPTED);
    expect(await events(repo)).toContain(LifecycleEvent.URGENT_ESCALATION);
    // Not flagged a possible duplicate: the only prior attempt was provably rejected.
    expect(await events(repo)).not.toContain(LifecycleEvent.ISSUE_POSSIBLE_DUPLICATE);
  });

  it('treats an ok:false body as a definite non-delivery and redelivers it', async () => {
    const inCall = vi.fn().mockResolvedValue({ ok: false });
    await submitIssue(CALL, repo, ISSUE, { client: client(inCall) });

    const fresh = vi.fn().mockResolvedValue(OK);
    const result = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(result.delivered).toBe(1);
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['429 rate limit', new GuidedBoostError('rate_limit', 'slow down', { status: 429 })],
    ['401 auth', new GuidedBoostError('auth', 'unauthorized', { status: 401 })],
    ['404 not found', new GuidedBoostError('not_found', 'no route', { status: 404 })],
  ])('redelivers after a definite provider error (%s)', async (_label, error) => {
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(error)) });

    const fresh = vi.fn().mockResolvedValue(OK);
    const result = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(result.delivered).toBe(1);
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('is terminal once sent: repeated sweeps never re-POST a delivered issue', async () => {
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(definite())) });
    const fresh = vi.fn().mockResolvedValue(OK);

    await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });
    const again = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });
    const andAgain = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(again.attempted).toBe(0);
    expect(andAgain.attempted).toBe(0);
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('a repeated in-call log_issue after a successful redelivery is deduplicated (no 2nd POST)', async () => {
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(definite())) });
    const submit = vi.fn().mockResolvedValue(OK);
    await sweepFailedIssues(repo, { client: client(submit) }, { now: later() });

    const repeat = await submitIssue(CALL, repo, ISSUE, { client: client(submit) });

    expect(repeat.deduplicated).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('does not redeliver a fresh failure before the idle window (no race with the live call)', async () => {
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(definite())) });
    const fresh = vi.fn().mockResolvedValue(OK);

    const result = await sweepFailedIssues(repo, { client: client(fresh) }, { now: Date.now() });

    expect(result.attempted).toBe(0);
    expect(fresh).not.toHaveBeenCalled();
  });

  it('redelivers only the failed issue when a call has several, leaving sent ones alone', async () => {
    const other: SubmitIssueParams = {
      issue: 'Also, please update my dietary requirements.',
      kind: 'question',
      urgency: 'normal',
    };
    const inCall = vi
      .fn()
      .mockResolvedValueOnce(OK) // `other` delivered in-call
      .mockRejectedValueOnce(definite()); // ISSUE rejected in-call
    await submitIssue(CALL, repo, other, { client: client(inCall) });
    await submitIssue(CALL, repo, ISSUE, { client: client(inCall) });

    const fresh = vi.fn().mockResolvedValue(OK);
    const result = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(result).toMatchObject({ attempted: 1, delivered: 1 });
    expect((fresh.mock.calls[0]?.[0] as { issue: string }).issue).toBe(ISSUE.issue);
  });
});

describe('L7 — UNCERTAIN outcomes are never auto-retried', () => {
  let repo: CallRepository;

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: CALL, callerNumber: '+15551230077' });
  });

  it.each([
    ['timeout', timeout()],
    ['5xx', serverError()],
    ['unreadable 2xx body (contract)', new GuidedBoostError('contract', 'bad json')],
    ['unexpected non-provider throw', new Error('socket hang up')],
  ])('does not re-POST after an in-call %s; surfaces it for review', async (_label, error) => {
    const inCall = vi.fn().mockRejectedValue(error);
    await submitIssue(CALL, repo, ISSUE, { client: client(inCall) });

    const fresh = vi.fn().mockResolvedValue(OK);
    const result = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(result.attempted).toBe(0);
    expect(result.needsReview).toBe(1);
    expect(fresh).not.toHaveBeenCalled(); // no duplicate-risk re-POST
  });

  it('a redelivery that itself times out becomes uncertain and is never retried again', async () => {
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(definite())) });

    const flaky = vi.fn().mockRejectedValue(timeout());
    const first = await sweepFailedIssues(repo, { client: client(flaky) }, { now: later() });
    const second = await sweepFailedIssues(repo, { client: client(flaky) }, { now: later() });

    expect(first).toMatchObject({ attempted: 1, delivered: 0, needsReview: 1 });
    expect(second).toMatchObject({ attempted: 0, needsReview: 1 });
    expect(flaky).toHaveBeenCalledTimes(1);
  });

  it('sticky: an uncertain attempt followed by a definite one is still never auto-retried', async () => {
    // Attempt 1 times out (may have landed). The agent retries in-call; attempt 2 is
    // rejected (definite). Attempt 1 could still have created the issue, so a sweep
    // re-POST could duplicate it — the sweep must hold it for review.
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(timeout())) });
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(definite())) });

    const fresh = vi.fn().mockResolvedValue(OK);
    const result = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(result).toMatchObject({ attempted: 0, needsReview: 1 });
    expect(fresh).not.toHaveBeenCalled();
  });
});

describe('L7 — process crash mid-POST', () => {
  let repo: CallRepository;
  const sig = issueSignature(ISSUE.kind, ISSUE.urgency, ISSUE.issue);

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: CALL, callerNumber: '+15551230077' });
  });

  it('reaps a crashed in-flight claim to uncertain; it is never re-POSTed and is surfaced', async () => {
    // The process claimed the delivery, started the POST, and died: no sent / failed /
    // uncertain write ever happened. The POST may or may not have landed.
    const t0 = Date.now();
    await repo.claimIssueDelivery(CALL, sig, 60_000, ISSUE, t0);

    const fresh = vi.fn().mockResolvedValue(OK);
    const result = await sweepFailedIssues(
      repo,
      { client: client(fresh) },
      { now: t0 + ISSUE_STALE_CLAIM_MS + 1_000 },
    );

    expect(result).toMatchObject({ reaped: 1, attempted: 0, needsReview: 1 });
    expect(fresh).not.toHaveBeenCalled();

    // Idempotent: a later sweep does not reap it again or re-POST it.
    const again = await sweepFailedIssues(
      repo,
      { client: client(fresh) },
      { now: t0 + ISSUE_STALE_CLAIM_MS + 120_000 },
    );
    expect(again).toMatchObject({ reaped: 0, attempted: 0, needsReview: 1 });
    expect(fresh).not.toHaveBeenCalled();
  });

  it('never reaps a claim that is still within its window (an in-flight POST)', async () => {
    const t0 = Date.now();
    await repo.claimIssueDelivery(CALL, sig, 60_000, ISSUE, t0);

    const result = await sweepFailedIssues(
      repo,
      { client: client(vi.fn()) },
      { now: t0 + 30_000 },
    );

    expect(result.reaped).toBe(0);
  });

  it('if the agent re-raises a reaped (crashed) issue in-call, it is NOT re-sent (L7-A)', async () => {
    const t0 = Date.now();
    await repo.claimIssueDelivery(CALL, sig, 60_000, ISSUE, t0);
    await sweepFailedIssues(
      repo,
      { client: client(vi.fn()) },
      { now: t0 + ISSUE_STALE_CLAIM_MS + 1_000 },
    );

    const submit = vi.fn().mockResolvedValue(OK);
    const r = await submitIssue(CALL, repo, ISSUE, { client: client(submit) });

    expect(r).toMatchObject({ outcome: 'uncertain', suppressed: true });
    expect(submit).not.toHaveBeenCalled();
    expect(await events(repo)).toContain(LifecycleEvent.ISSUE_RETRY_SUPPRESSED);
  });

  it('an expired claim met by a same-call retry (before any reap) becomes uncertain, not re-sent', async () => {
    // The in-flight POST crashed; well before the 10-min reaper, the agent retries once
    // the 60s lease has lapsed. The claim itself must convert it to uncertain.
    const t0 = Date.now();
    await repo.claimIssueDelivery(CALL, sig, 60_000, ISSUE, t0);

    const submit = vi.fn().mockResolvedValue(OK);
    const r = await submitIssue(CALL, repo, ISSUE, { client: client(submit), now: t0 + 61_000 });

    expect(r).toMatchObject({ outcome: 'uncertain', suppressed: true });
    expect(submit).not.toHaveBeenCalled();
    const swept = await sweepFailedIssues(repo, { client: client(submit) }, { now: later() });
    expect(swept).toMatchObject({ attempted: 0, needsReview: 1 });
  });
});

describe('L7 — concurrency', () => {
  let repo: CallRepository;

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: CALL, callerNumber: '+15551230077' });
    await submitIssue(CALL, repo, ISSUE, {
      client: client(vi.fn().mockRejectedValue(definite())),
    });
  });

  it('two concurrent sweeps (e.g. two instances) POST the recovered issue exactly once', async () => {
    const submit = vi.fn().mockResolvedValue(OK);
    const now = later();

    const [a, b] = await Promise.all([
      sweepFailedIssues(repo, { client: client(submit) }, { now }),
      sweepFailedIssues(repo, { client: client(submit) }, { now }),
    ]);

    expect(submit).toHaveBeenCalledTimes(1);
    expect(a.delivered + b.delivered).toBe(1);
  });

  it('a sweep racing an in-call retry of the same issue POSTs exactly once', async () => {
    const submit = vi.fn().mockResolvedValue(OK);
    const now = later();

    await Promise.all([
      sweepFailedIssues(repo, { client: client(submit) }, { now }),
      submitIssue(CALL, repo, ISSUE, { client: client(submit), now }),
    ]);

    expect(submit).toHaveBeenCalledTimes(1);
  });
});

describe('L7 — bounded retry and terminal states', () => {
  let repo: CallRepository;

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: CALL, callerNumber: '+15551230077' });
  });

  it('stops after ISSUE_REDELIVERY_MAX_ATTEMPTS total attempts and surfaces the issue', async () => {
    const reject = vi.fn().mockRejectedValue(definite());
    await submitIssue(CALL, repo, ISSUE, { client: client(reject) }); // attempt 1 (in-call)

    // Run far more sweeps than the cap allows.
    for (let i = 0; i < ISSUE_REDELIVERY_MAX_ATTEMPTS + 5; i += 1) {
      await sweepFailedIssues(repo, { client: client(reject) }, { now: later() });
    }

    // Exactly MAX_ATTEMPTS POSTs in total: 1 in-call + (MAX - 1) redeliveries.
    expect(reject).toHaveBeenCalledTimes(ISSUE_REDELIVERY_MAX_ATTEMPTS);
    const final = await sweepFailedIssues(repo, { client: client(reject) }, { now: later() });
    expect(final).toMatchObject({ attempted: 0, needsReview: 1 });
  });

  it('ages a definite failure out of redelivery after ISSUE_REDELIVERY_MAX_AGE_MS', async () => {
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(definite())) });
    const fresh = vi.fn().mockResolvedValue(OK);

    const result = await sweepFailedIssues(
      repo,
      { client: client(fresh) },
      { now: Date.now() + ISSUE_REDELIVERY_MAX_AGE_MS + 10 * 60_000 },
    );

    expect(result).toMatchObject({ attempted: 0, needsReview: 1 });
    expect(fresh).not.toHaveBeenCalled();
  });

  it('never sends a persisted payload whose kind/urgency is outside the contract', async () => {
    const sig = 'bogus-signature';
    await repo.claimIssueDelivery(CALL, sig, 60_000, {
      issue: 'something',
      kind: 'not_a_kind',
      urgency: 'normal',
    });
    await repo.abandonIssueDelivery(CALL, sig);
    const fresh = vi.fn().mockResolvedValue(OK);

    const result = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(result.attempted).toBe(0);
    expect(fresh).not.toHaveBeenCalled();
  });

  it('is contained: a repository failure in one phase never throws out of the sweep', async () => {
    vi.spyOn(repo, 'reapStaleIssueClaims').mockRejectedValue(new Error('db down'));
    vi.spyOn(repo, 'findRedeliverableIssues').mockRejectedValue(new Error('db down'));
    vi.spyOn(repo, 'countIssuesNeedingReview').mockRejectedValue(new Error('db down'));

    const result = await sweepFailedIssues(repo, { client: client(vi.fn()) }, { now: later() });

    expect(result).toEqual({ reaped: 0, attempted: 0, delivered: 0, needsReview: -1 });
  });
});

describe('L7-A — ledger claim model (mirrored by the Postgres claim)', () => {
  const sig = 'sig-model';
  const payload = { issue: 'x', kind: 'question', urgency: 'normal' };
  let repo: CallRepository;

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: CALL });
  });

  it('fresh claim → claimed', async () => {
    expect(await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).toEqual({ claimed: true });
  });

  it('reclaim after a definite failure → claimed (clean, bounded retry allowed)', async () => {
    await repo.claimIssueDelivery(CALL, sig, 60_000, payload);
    await repo.abandonIssueDelivery(CALL, sig);
    expect(await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).toEqual({ claimed: true });
  });

  it('after an uncertain failure → refused: uncertain', async () => {
    await repo.claimIssueDelivery(CALL, sig, 60_000, payload);
    await repo.releaseIssueDeliveryLease(CALL, sig);
    expect(await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).toEqual({
      claimed: false,
      refusal: 'uncertain',
    });
  });

  it('a crashed (lease-expired) claim → refused: uncertain, and the row becomes uncertain', async () => {
    const t0 = Date.now();
    await repo.claimIssueDelivery(CALL, sig, 60_000, payload, t0);
    expect(await repo.claimIssueDelivery(CALL, sig, 60_000, payload, t0 + 61_000)).toEqual({
      claimed: false,
      refusal: 'uncertain',
    });
    // Terminal: a later claim, even much later, is still refused.
    expect(
      (await repo.claimIssueDelivery(CALL, sig, 60_000, payload, t0 + 3_600_000)).claimed,
    ).toBe(false);
    expect(await repo.countIssuesNeedingReview()).toBe(1);
  });

  it('a live claim → refused: in_flight; a sent row → refused: sent', async () => {
    await repo.claimIssueDelivery(CALL, sig, 60_000, payload);
    expect(await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).toEqual({
      claimed: false,
      refusal: 'in_flight',
    });
    await repo.markIssueDeliverySent(CALL, sig);
    expect(await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).toEqual({
      claimed: false,
      refusal: 'sent',
    });
  });

  it('definite rejections stop at the cap → refused: exhausted', async () => {
    for (let i = 0; i < ISSUE_REDELIVERY_MAX_ATTEMPTS; i += 1) {
      expect((await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).claimed).toBe(true);
      await repo.abandonIssueDelivery(CALL, sig);
    }
    expect(await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).toEqual({
      claimed: false,
      refusal: 'exhausted',
    });
  });

  it('a slow holder whose expired claim was marked uncertain cannot downgrade it on rejection', async () => {
    const t0 = Date.now();
    await repo.claimIssueDelivery(CALL, sig, 60_000, payload, t0); // holder A, slow POST
    await repo.claimIssueDelivery(CALL, sig, 60_000, payload, t0 + 61_000); // B → uncertain
    await repo.abandonIssueDelivery(CALL, sig); // A finally gets a 4xx
    expect((await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).claimed).toBe(false);
    expect(await repo.findRedeliverableIssues(0, 50, later())).toEqual([]);
  });

  it('a slow holder whose expired claim was marked uncertain still records a real send', async () => {
    const t0 = Date.now();
    await repo.claimIssueDelivery(CALL, sig, 60_000, payload, t0);
    await repo.claimIssueDelivery(CALL, sig, 60_000, payload, t0 + 61_000);
    await repo.markIssueDeliverySent(CALL, sig); // A's POST actually succeeded
    expect(await repo.claimIssueDelivery(CALL, sig, 60_000, payload)).toEqual({
      claimed: false,
      refusal: 'sent',
    });
    expect(await repo.countIssuesNeedingReview()).toBe(0);
  });
});

describe('L7-A — same-call retry protection after an UNCERTAIN outcome', () => {
  let repo: CallRepository;

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: CALL, callerNumber: '+15551230077' });
  });

  const UNCERTAIN: Array<[string, () => unknown]> = [
    ['timeout', timeout],
    ['5xx', serverError],
    ['unreadable 2xx body (contract)', () => new GuidedBoostError('contract', 'bad json')],
    ['transport error', () => new GuidedBoostError('network', 'ECONNRESET')],
    ['unexpected non-provider throw', () => new Error('socket hang up')],
  ];

  it.each(UNCERTAIN)(
    'sequential: after an in-call %s, repeated same-call retries send nothing more',
    async (_label, makeError) => {
      const submit = vi.fn().mockRejectedValueOnce(makeError()).mockResolvedValue(OK);
      const first = await submitIssue(CALL, repo, ISSUE, { client: client(submit) });
      expect(first.outcome).toBe('uncertain');

      const retries = [];
      for (let i = 0; i < 3; i += 1) {
        retries.push(await submitIssue(CALL, repo, ISSUE, { client: client(submit) }));
      }

      expect(submit).toHaveBeenCalledTimes(1); // only the original attempt
      for (const r of retries) {
        expect(r).toMatchObject({ outcome: 'uncertain', deduplicated: true, suppressed: true });
        expect(r.alertSent).toBeUndefined(); // never claims a fresh alert
      }
      const suppressed = (await events(repo)).filter(
        (e) => e === LifecycleEvent.ISSUE_RETRY_SUPPRESSED,
      );
      expect(suppressed).toHaveLength(3);
      expect(await events(repo)).not.toContain(LifecycleEvent.ISSUE_POSSIBLE_DUPLICATE);
    },
  );

  it.each(UNCERTAIN)(
    'concurrent: after an in-call %s, simultaneous same-call retries send nothing more',
    async (_label, makeError) => {
      const submit = vi.fn().mockRejectedValueOnce(makeError()).mockResolvedValue(OK);
      await submitIssue(CALL, repo, ISSUE, { client: client(submit) });

      const results = await Promise.all(
        Array.from({ length: 5 }, () => submitIssue(CALL, repo, ISSUE, { client: client(submit) })),
      );

      expect(submit).toHaveBeenCalledTimes(1);
      expect(results.every((r) => r.outcome === 'uncertain' && r.suppressed === true)).toBe(true);
    },
  );

  it('concurrent first attempt that times out: the racing duplicate never POSTs either', async () => {
    // Two simultaneous log_issue calls; the winner's POST times out. The loser saw a live
    // claim (in_flight) and stood down; a later retry sees 'uncertain' and stands down.
    let rejectFirst!: (e: unknown) => void;
    const submit = vi.fn().mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    const winner = submitIssue(CALL, repo, ISSUE, { client: client(submit) });
    const loser = submitIssue(CALL, repo, ISSUE, { client: client(submit) });
    const loserResult = await loser;
    rejectFirst(timeout());
    const winnerResult = await winner;
    const later1 = await submitIssue(CALL, repo, ISSUE, { client: client(submit) });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(loserResult).toMatchObject({ outcome: 'sent', deduplicated: true });
    expect(winnerResult.outcome).toBe('uncertain');
    expect(later1).toMatchObject({ outcome: 'uncertain', suppressed: true });
  });

  it('a durable sweep never resends a same-call-suppressed issue either', async () => {
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn().mockRejectedValue(timeout())) });
    await submitIssue(CALL, repo, ISSUE, { client: client(vi.fn()) }); // suppressed retry
    const fresh = vi.fn().mockResolvedValue(OK);

    const r = await sweepFailedIssues(repo, { client: client(fresh) }, { now: later() });

    expect(r).toMatchObject({ attempted: 0, needsReview: 1 });
    expect(fresh).not.toHaveBeenCalled();
  });

  it('a DIFFERENT issue in the same call is still sent after an uncertain one', async () => {
    const submit = vi.fn().mockRejectedValueOnce(timeout()).mockResolvedValue(OK);
    await submitIssue(CALL, repo, ISSUE, { client: client(submit) });

    const other = await submitIssue(
      CALL,
      repo,
      { issue: 'Separate question: can I add a traveller?', kind: 'question', urgency: 'normal' },
      { client: client(submit) },
    );

    expect(other).toMatchObject({ outcome: 'sent', deduplicated: false });
    expect(submit).toHaveBeenCalledTimes(2);
  });
});

describe('L7-A — preserved: definite-rejection retries and delivered issues', () => {
  let repo: CallRepository;

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: CALL, callerNumber: '+15551230077' });
  });

  it('a same-call retry after a definite rejection is re-POSTed and can succeed', async () => {
    const submit = vi.fn().mockRejectedValueOnce(definite()).mockResolvedValue(OK);
    expect((await submitIssue(CALL, repo, ISSUE, { client: client(submit) })).outcome).toBe(
      'failed',
    );
    const retry = await submitIssue(CALL, repo, ISSUE, { client: client(submit) });

    expect(retry).toMatchObject({ outcome: 'sent', deduplicated: false });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('same-call definite-rejection retries stop at the attempt cap (shared with the sweep)', async () => {
    const reject = vi.fn().mockRejectedValue(definite());
    const outcomes = [];
    for (let i = 0; i < ISSUE_REDELIVERY_MAX_ATTEMPTS + 3; i += 1) {
      outcomes.push(await submitIssue(CALL, repo, ISSUE, { client: client(reject) }));
    }

    expect(reject).toHaveBeenCalledTimes(ISSUE_REDELIVERY_MAX_ATTEMPTS);
    expect(outcomes.at(-1)).toMatchObject({ outcome: 'failed', suppressed: true });
    expect(await events(repo)).toContain(LifecycleEvent.ISSUE_RETRY_SUPPRESSED);
    const swept = await sweepFailedIssues(repo, { client: client(reject) }, { now: later() });
    expect(swept).toMatchObject({ attempted: 0, needsReview: 1 });
  });

  it('a delivered issue still deduplicates a same-call retry as sent (unchanged)', async () => {
    const submit = vi.fn().mockResolvedValue(OK);
    const first = await submitIssue(CALL, repo, ISSUE, { client: client(submit) });
    const again = await submitIssue(CALL, repo, ISSUE, { client: client(submit) });

    expect(first).toMatchObject({ outcome: 'sent', deduplicated: false, alertSent: true });
    expect(again).toMatchObject({ outcome: 'sent', deduplicated: true });
    expect(again.suppressed).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
