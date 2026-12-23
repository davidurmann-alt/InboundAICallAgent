import { describe, expect, it, vi } from 'vitest';
import { processToolRequest } from './inboundTools.service.js';
import { buildInquiryInput } from './inquiry.service.js';
import {
  createInMemoryCallRepository,
  type CallRepository,
} from '../repositories/callRepository.js';
import { BookingStatus } from '../domain/call.js';
import { TOOL } from '../integrations/retell/functionSchemas.js';
import { GuidedBoostError } from '../integrations/guidedBoost/errors.js';
import { fakeGuidedBoostClient, signedPayload, TEST_API_KEY } from '../testing/helpers.js';

/**
 * Phase 3 BOOK-2 — an appointment is created at most once per call.
 *
 * Guided Boost's team-appointment POST is single-shot and not idempotent. Two
 * book_consultation invocations racing (a Retell retry while the first booking is still
 * in flight), or a retry after an UNCERTAIN failure (timeout / 5xx — the appointment
 * may already exist), must never produce a second appointment. Only a DEFINITE
 * rejection may be retried.
 */

const CALL_ID = 'call_book_race';
const SLOT = '2026-11-20T09:30:00.000Z';
const ARGS = { confirmed: true, starts_at: SLOT, meeting_type: 'phone', timezone: 'Asia/Kolkata' };
const BOOKED = { appointmentId: 'A1', status: 'booked', agentName: 'Grace', startsAt: SLOT };

async function seeded(): Promise<CallRepository> {
  const repo = createInMemoryCallRepository();
  await repo.createOrGetInbound({ retellCallId: CALL_ID, callerNumber: '+12318310814' });
  await repo.update(CALL_ID, { leadId: 'L1' });
  return repo;
}

function gb(bookTeamAppointment: ReturnType<typeof vi.fn>) {
  return fakeGuidedBoostClient({
    getTeamSlots: vi.fn().mockResolvedValue({ slots: [{ starts_at: SLOT }], mode: 'pool' }),
    bookTeamAppointment,
  });
}

async function book(repo: CallRepository, client: ReturnType<typeof gb>) {
  const { rawBody, signature } = signedPayload(
    { call: { call_id: CALL_ID, from_number: '+12318310814' }, name: TOOL.BOOK_CONSULTATION, args: ARGS },
    TEST_API_KEY,
  );
  const r = await processToolRequest({ rawBody, signature, apiKey: TEST_API_KEY, repo, client });
  if (r.status !== 'ok') throw new Error(`tool not ok: ${r.status}`);
  return r.payload;
}

describe('BOOK-2 — concurrent book_consultation in one call', () => {
  it('two simultaneous invocations create exactly ONE appointment', async () => {
    const repo = await seeded();
    const bookTeamAppointment = vi
      .fn()
      .mockImplementation(() => new Promise((res) => setTimeout(() => res(BOOKED), 200)));
    const client = gb(bookTeamAppointment);

    const [a, b] = await Promise.all([book(repo, client), book(repo, client)]);

    expect(bookTeamAppointment).toHaveBeenCalledTimes(1);
    const booked = [a, b].filter((p) => p['booked'] === true && p['already_booked'] !== true);
    expect(booked).toHaveLength(1);
    const loser = [a, b].find((p) => p !== booked[0])!;
    expect(loser['booked']).not.toBe(true); // never a second success claim from the race
    expect(loser['booking_in_progress']).toBe(true);
    expect((await repo.getByRetellCallId(CALL_ID))?.bookingStatus).toBe(BookingStatus.CONFIRMED);
  });

  it('five simultaneous invocations still create exactly ONE appointment', async () => {
    const repo = await seeded();
    const bookTeamAppointment = vi
      .fn()
      .mockImplementation(() => new Promise((res) => setTimeout(() => res(BOOKED), 100)));
    const client = gb(bookTeamAppointment);

    await Promise.all(Array.from({ length: 5 }, () => book(repo, client)));

    expect(bookTeamAppointment).toHaveBeenCalledTimes(1);
  });
});

describe('BOOK-2 — retry after an UNCERTAIN booking failure', () => {
  it.each([
    ['timeout', new GuidedBoostError('network', 'request timed out')],
    ['5xx', new GuidedBoostError('server', 'upstream 503', { status: 503 })],
    // BOOK-3: a 2xx without a readable appointment, or an unexpected throw, MAY have booked.
    ['unreadable/appointment-less 2xx (contract)', new GuidedBoostError('contract', 'bad shape')],
    ['unexpected non-provider throw', new Error('socket hang up')],
  ])('after a %s the server refuses to book again (the appointment may exist)', async (_l, err) => {
    const repo = await seeded();
    const bookTeamAppointment = vi.fn().mockRejectedValueOnce(err).mockResolvedValue(BOOKED);
    const client = gb(bookTeamAppointment);

    const first = await book(repo, client);
    const retry = await book(repo, client);

    expect(first['booked']).toBe(false);
    expect(bookTeamAppointment).toHaveBeenCalledTimes(1); // no second appointment POST
    expect(retry['booked']).not.toBe(true);
    expect(retry['booking_in_progress']).toBe(true);
    const record = await repo.getByRetellCallId(CALL_ID);
    expect(record?.bookingStatus).toBe(BookingStatus.ATTEMPTED); // held, not retryable FAILED
  });

  it('the follow-up inquiry tells operators the booking is UNCONFIRMED (verify before re-booking)', async () => {
    const repo = await seeded();
    await book(repo, gb(vi.fn().mockRejectedValue(new GuidedBoostError('network', 'timed out'))));

    const record = (await repo.getByRetellCallId(CALL_ID))!;
    const input = buildInquiryInput(record, 'HW');

    expect(input.notes ?? '').toMatch(/unconfirmed/i);
    expect(input.consultationStatus).toBe('requested');
  });
});

describe('BOOK-2 — preserved behaviour', () => {
  it.each([
    ['429 rate limit', new GuidedBoostError('rate_limit', 'slow down', { status: 429 })],
    ['401 auth', new GuidedBoostError('auth', 'unauthorized', { status: 401 })],
  ])('a definite %s rejection may be retried (it was provably not booked)', async (_l, err) => {
    const repo = await seeded();
    const bookTeamAppointment = vi.fn().mockRejectedValueOnce(err).mockResolvedValue(BOOKED);
    const client = gb(bookTeamAppointment);

    await book(repo, client);
    const retry = await book(repo, client);

    expect(retry['booked']).toBe(true);
    expect(bookTeamAppointment).toHaveBeenCalledTimes(2);
  });

  it('a DEFINITE rejection (4xx) may be retried and then succeed', async () => {
    const repo = await seeded();
    const bookTeamAppointment = vi
      .fn()
      .mockRejectedValueOnce(new GuidedBoostError('client', 'bad request', { status: 400 }))
      .mockResolvedValue(BOOKED);
    const client = gb(bookTeamAppointment);

    const first = await book(repo, client);
    const retry = await book(repo, client);

    expect(first['booked']).toBe(false);
    expect(retry['booked']).toBe(true);
    expect(bookTeamAppointment).toHaveBeenCalledTimes(2);
  });

  it('after a confirmed booking a retry returns the existing appointment (FIX-2 unchanged)', async () => {
    const repo = await seeded();
    const bookTeamAppointment = vi.fn().mockResolvedValue(BOOKED);
    const client = gb(bookTeamAppointment);

    await book(repo, client);
    const again = await book(repo, client);

    expect(again).toMatchObject({ booked: true, already_booked: true, appointment_id: 'A1' });
    expect(bookTeamAppointment).toHaveBeenCalledTimes(1);
  });
});
