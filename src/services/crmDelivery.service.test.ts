import { describe, expect, it, vi } from 'vitest';
import {
  deliverInboundCrm,
  sweepFailedInquiries,
  sweepPendingCrmDeliveries,
} from './crmDelivery.service.js';
import {
  createInMemoryCallRepository,
  type CallRepository,
} from '../repositories/callRepository.js';
import {
  CallOutcome,
  CallStatus,
  InquiryStatus,
  INQUIRY_REDELIVERY_MAX_AGE_MS,
  LifecycleEvent,
} from '../domain/call.js';
import { fakeGuidedBoostClient } from '../testing/helpers.js';

const CALL_ID = 'call_crmdelivery';

/** Builds an ANALYZED call record ready for CRM delivery. */
async function analyzedRecord(
  repo: CallRepository,
  opts: { leadId?: string; callId?: string } = {},
): Promise<string> {
  const callId = opts.callId ?? CALL_ID;
  await repo.createOrGetInbound({ retellCallId: callId, inboundNumber: '+12318310814' });
  const patch: Parameters<CallRepository['update']>[1] = { outcome: CallOutcome.INFORMATION_PROVIDED };
  if (opts.leadId) patch.leadId = opts.leadId;
  await repo.update(callId, patch);
  await repo.advanceStatus(callId, CallStatus.ANALYZED);
  return callId;
}

describe('deliverInboundCrm — idempotent delivery', () => {
  it('delivers the note and the call record once, setting both completion markers', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    const addCallNote = vi.fn().mockResolvedValue(undefined);
    const submitInboundCall = vi.fn().mockResolvedValue({ ok: true, created: true });
    const client = fakeGuidedBoostClient({ addCallNote, submitInboundCall });

    const result = await deliverInboundCrm(CALL_ID, repo, { client });

    expect(result).toEqual({ delivered: true });
    expect(addCallNote).toHaveBeenCalledTimes(1);
    expect(submitInboundCall).toHaveBeenCalledTimes(1);
    const record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.crmUpdatedAt).toBeDefined();
    expect(record?.callRecordSentAt).toBeDefined();
    // The claim is released after delivery.
    expect(record?.crmDeliveryClaimedAt).toBeUndefined();
  });

  it('is a no-op on an already fully-delivered call (no CRM calls)', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    const addCallNote = vi.fn().mockResolvedValue(undefined);
    const submitInboundCall = vi.fn().mockResolvedValue({ ok: true, created: true });
    const client = fakeGuidedBoostClient({ addCallNote, submitInboundCall });

    await deliverInboundCrm(CALL_ID, repo, { client });
    const second = await deliverInboundCrm(CALL_ID, repo, { client });

    expect(second).toEqual({ delivered: false, skipped: 'already_done' });
    expect(addCallNote).toHaveBeenCalledTimes(1);
    expect(submitInboundCall).toHaveBeenCalledTimes(1);
  });
});

describe('deliverInboundCrm — failure injection and recovery', () => {
  it('recovers a PARTIAL failure: a failed note is retried while the sent call record is not resent', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    // Note fails the first time, succeeds the second; the call record always succeeds.
    const addCallNote = vi
      .fn()
      .mockRejectedValueOnce(new Error('gb note down'))
      .mockResolvedValue(undefined);
    const submitInboundCall = vi.fn().mockResolvedValue({ ok: true, created: true });
    const client = fakeGuidedBoostClient({ addCallNote, submitInboundCall });

    await deliverInboundCrm(CALL_ID, repo, { client });
    let record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.crmUpdatedAt).toBeUndefined(); // note not delivered yet
    expect(record?.callRecordSentAt).toBeDefined(); // call record already sent

    // A retry/sweep re-drives delivery.
    const second = await deliverInboundCrm(CALL_ID, repo, { client });

    expect(second).toEqual({ delivered: true });
    expect(addCallNote).toHaveBeenCalledTimes(2); // retried
    expect(submitInboundCall).toHaveBeenCalledTimes(1); // NOT resent (completion marker)
    record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.crmUpdatedAt).toBeDefined();
    expect(record?.callRecordSentAt).toBeDefined();
  });

  it('recovers a TOTAL failure: both deliveries retried until both complete', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    const addCallNote = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(undefined);
    const submitInboundCall = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue({ ok: true, created: true });
    const client = fakeGuidedBoostClient({ addCallNote, submitInboundCall });

    await deliverInboundCrm(CALL_ID, repo, { client });
    let record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.crmUpdatedAt).toBeUndefined();
    expect(record?.callRecordSentAt).toBeUndefined();

    await deliverInboundCrm(CALL_ID, repo, { client });
    record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.crmUpdatedAt).toBeDefined();
    expect(record?.callRecordSentAt).toBeDefined();
  });
});

describe('deliverInboundCrm — concurrency', () => {
  it('serializes concurrent deliveries so the non-idempotent note posts at most once', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    const addCallNote = vi.fn().mockResolvedValue(undefined);
    const submitInboundCall = vi.fn().mockResolvedValue({ ok: true, created: true });
    const client = fakeGuidedBoostClient({ addCallNote, submitInboundCall });

    const [a, b] = await Promise.all([
      deliverInboundCrm(CALL_ID, repo, { client }),
      deliverInboundCrm(CALL_ID, repo, { client }),
    ]);

    // Exactly one performed the work; the other stood down on the claim.
    const delivered = [a, b].filter((r) => r.delivered);
    const stoodDown = [a, b].filter((r) => !r.delivered);
    expect(delivered).toHaveLength(1);
    expect(stoodDown).toHaveLength(1);
    expect(addCallNote).toHaveBeenCalledTimes(1);
    expect(submitInboundCall).toHaveBeenCalledTimes(1);
    const record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.crmUpdatedAt).toBeDefined();
    expect(record?.callRecordSentAt).toBeDefined();
  });
});

describe('deliverInboundCrm — crash-recovery note duplicate observability', () => {
  const LEASE = 120_000;
  const T0 = 2_000_000;

  function hasPossibleDuplicate(lifecycle: { event: string }[]): boolean {
    return lifecycle.some((l) => l.event === LifecycleEvent.CRM_NOTE_POSSIBLE_DUPLICATE);
  }

  it('flags CRM_NOTE_POSSIBLE_DUPLICATE when it reclaims a crashed in-flight attempt', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    // Simulate a prior delivery that claimed the lease and then CRASHED (no release).
    await repo.claimCrmDelivery(CALL_ID, LEASE, T0);

    const addCallNote = vi.fn().mockResolvedValue(undefined);
    const submitInboundCall = vi.fn().mockResolvedValue({ ok: true, created: true });
    const client = fakeGuidedBoostClient({ addCallNote, submitInboundCall });

    // A later delivery runs after the lease has expired → it reclaims the stale lease.
    const result = await deliverInboundCrm(CALL_ID, repo, {
      client,
      leaseMs: LEASE,
      now: T0 + LEASE + 1,
    });

    expect(result).toEqual({ delivered: true });
    expect(addCallNote).toHaveBeenCalledTimes(1); // resent (never lose the note)
    const record = await repo.getByRetellCallId(CALL_ID);
    expect(hasPossibleDuplicate(record?.lifecycle ?? [])).toBe(true); // not silent
    expect(record?.crmUpdatedAt).toBeDefined();
  });

  it('does NOT flag a possible duplicate on a clean first delivery', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    const client = fakeGuidedBoostClient({
      addCallNote: vi.fn().mockResolvedValue(undefined),
      submitInboundCall: vi.fn().mockResolvedValue({ ok: true, created: true }),
    });

    await deliverInboundCrm(CALL_ID, repo, { client, leaseMs: LEASE, now: T0 });

    const record = await repo.getByRetellCallId(CALL_ID);
    expect(hasPossibleDuplicate(record?.lifecycle ?? [])).toBe(false);
  });

  it('does NOT flag a possible duplicate when the prior attempt failed cleanly (lease released)', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    // First attempt: the note POST fails cleanly (GB error), so the lease is released
    // in finally and nothing was delivered. A clean failure must not look like a crash.
    const addCallNote = vi
      .fn()
      .mockRejectedValueOnce(new Error('gb 500'))
      .mockResolvedValue(undefined);
    const client = fakeGuidedBoostClient({
      addCallNote,
      submitInboundCall: vi.fn().mockResolvedValue({ ok: true, created: true }),
    });

    await deliverInboundCrm(CALL_ID, repo, { client, leaseMs: LEASE, now: T0 });
    await deliverInboundCrm(CALL_ID, repo, { client, leaseMs: LEASE, now: T0 + 1000 });

    expect(addCallNote).toHaveBeenCalledTimes(2); // retried
    const record = await repo.getByRetellCallId(CALL_ID);
    expect(hasPossibleDuplicate(record?.lifecycle ?? [])).toBe(false); // no false flag
    expect(record?.crmUpdatedAt).toBeDefined();
  });
});

describe('sweepPendingCrmDeliveries', () => {
  it('recovers an idle, incomplete ANALYZED call and ignores complete / too-fresh ones', async () => {
    const repo = createInMemoryCallRepository();
    // Pending: analyzed, has a lead, never delivered.
    await analyzedRecord(repo, { leadId: 'L1', callId: 'call_pending' });
    // Complete: delivered fully (markers set) — must be skipped.
    await analyzedRecord(repo, { leadId: 'L2', callId: 'call_done' });
    await repo.update('call_done', {
      crmUpdatedAt: new Date().toISOString(),
      callRecordSentAt: new Date().toISOString(),
    });

    const addCallNote = vi.fn().mockResolvedValue(undefined);
    const submitInboundCall = vi.fn().mockResolvedValue({ ok: true, created: true });
    const client = fakeGuidedBoostClient({ addCallNote, submitInboundCall });

    // A future `now` makes the pending record "idle" past the threshold; the complete
    // record is excluded regardless of age.
    const future = Date.now() + 10 * 60_000;
    const result = await sweepPendingCrmDeliveries(
      repo,
      { client },
      { olderThanMs: 60_000, limit: 50, now: future },
    );

    expect(result.attempted).toBe(1);
    expect(result.delivered).toBe(1);
    expect(addCallNote).toHaveBeenCalledTimes(1);
    expect((await repo.getByRetellCallId('call_pending'))?.crmUpdatedAt).toBeDefined();
  });

  it('does not pick up a call that is still fresh (avoids racing a live webhook)', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1', callId: 'call_fresh' });
    const client = fakeGuidedBoostClient();

    // now is the present; the record was just updated, so it is younger than olderThanMs.
    const result = await sweepPendingCrmDeliveries(repo, { client }, { olderThanMs: 60_000 });

    expect(result.attempted).toBe(0);
  });
});

describe('sweepFailedInquiries — failed-inquiry redelivery (F2)', () => {
  /** An ANALYZED call whose in-call inquiry delivery FAILED (retained locally). */
  async function failedInquiryRecord(
    repo: CallRepository,
    opts: { callId?: string; leadId?: string } = {},
  ): Promise<string> {
    const callId = await analyzedRecord(repo, opts);
    await repo.update(callId, { inquiryStatus: InquiryStatus.FAILED });
    return callId;
  }

  it('re-drives an idle FAILED inquiry (no lead captured) and marks it SENT, adopting the lead', async () => {
    const repo = createInMemoryCallRepository();
    // The silent-loss case: inquiry failed before any lead was obtained.
    await failedInquiryRecord(repo);
    const submitInboundInquiry = vi.fn().mockResolvedValue({
      ok: true,
      lead_id: 'L-new',
      person_id: null,
      person_key: null,
      created: true,
      known_person: false,
      owner: null,
    });
    const client = fakeGuidedBoostClient({ submitInboundInquiry });

    // A future `now` pushes the record past the idle threshold (it was just updated).
    const future = Date.now() + 10 * 60_000;
    const result = await sweepFailedInquiries(repo, { client }, { olderThanMs: 60_000, now: future });

    expect(result).toEqual({ attempted: 1, delivered: 1 });
    expect(submitInboundInquiry).toHaveBeenCalledTimes(1);
    const record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.inquiryStatus).toBe(InquiryStatus.SENT);
    expect(record?.leadId).toBe('L-new'); // the newly-created lead is adopted — not lost
  });

  it('ignores an inquiry that already succeeded (SENT)', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1', callId: 'call_sent' });
    await repo.update('call_sent', { inquiryStatus: InquiryStatus.SENT });
    const submitInboundInquiry = vi.fn();
    const client = fakeGuidedBoostClient({ submitInboundInquiry });

    const result = await sweepFailedInquiries(
      repo,
      { client },
      { olderThanMs: 60_000, now: Date.now() + 10 * 60_000 },
    );

    expect(result.attempted).toBe(0);
    expect(submitInboundInquiry).not.toHaveBeenCalled();
  });

  it('does not pick up a FAILED inquiry that is still fresh (avoids racing a live call)', async () => {
    const repo = createInMemoryCallRepository();
    await failedInquiryRecord(repo, { callId: 'call_fresh' });
    const client = fakeGuidedBoostClient();

    // now is the present; the record was just updated, so it is younger than olderThanMs.
    const result = await sweepFailedInquiries(repo, { client }, { olderThanMs: 60_000 });

    expect(result.attempted).toBe(0);
  });

  it('retains the inquiry as FAILED when redelivery fails again (bounded retry, no data loss)', async () => {
    const repo = createInMemoryCallRepository();
    await failedInquiryRecord(repo);
    const submitInboundInquiry = vi.fn().mockRejectedValue(new Error('gb still down'));
    const client = fakeGuidedBoostClient({ submitInboundInquiry });

    const result = await sweepFailedInquiries(
      repo,
      { client },
      { olderThanMs: 60_000, now: Date.now() + 10 * 60_000 },
    );

    expect(result).toEqual({ attempted: 1, delivered: 0 });
    expect(submitInboundInquiry).toHaveBeenCalledTimes(1);
    const record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.inquiryStatus).toBe(InquiryStatus.FAILED); // retained for the next sweep
  });

  it('ages a permanently-failing inquiry out of the sweep after the max-age window', async () => {
    const repo = createInMemoryCallRepository();
    await failedInquiryRecord(repo);
    const submitInboundInquiry = vi.fn();
    const client = fakeGuidedBoostClient({ submitInboundInquiry });

    // `now` is past the max-age window relative to the record's creation.
    const beyond = Date.now() + INQUIRY_REDELIVERY_MAX_AGE_MS + 10 * 60_000;
    const result = await sweepFailedInquiries(repo, { client }, { olderThanMs: 60_000, now: beyond });

    expect(result.attempted).toBe(0);
    expect(submitInboundInquiry).not.toHaveBeenCalled();
  });
});

describe('claimCrmDelivery — lease', () => {
  it('holds within the lease and is reclaimable after it expires or on release', async () => {
    const repo = createInMemoryCallRepository();
    await analyzedRecord(repo, { leadId: 'L1' });
    const t0 = 1_000_000;
    const lease = 120_000;

    expect(await repo.claimCrmDelivery(CALL_ID, lease, t0)).toBe(true);
    // A concurrent claim within the lease stands down.
    expect(await repo.claimCrmDelivery(CALL_ID, lease, t0 + lease / 2)).toBe(false);
    // After the lease expires it is reclaimable (crashed holder recovery).
    expect(await repo.claimCrmDelivery(CALL_ID, lease, t0 + lease + 1)).toBe(true);
    // Explicit release makes it immediately reclaimable.
    await repo.releaseCrmDelivery(CALL_ID);
    expect(await repo.claimCrmDelivery(CALL_ID, lease, t0 + lease + 2)).toBe(true);
  });
});
