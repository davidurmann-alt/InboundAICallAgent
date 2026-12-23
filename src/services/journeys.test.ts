import { describe, expect, it, vi } from 'vitest';
import { processInboundWebhook } from './inboundWebhook.service.js';
import { processToolRequest } from './inboundTools.service.js';
import {
  createInMemoryCallRepository,
  type CallRepository,
} from '../repositories/callRepository.js';
import { BookingStatus, CallOutcome, InquiryStatus } from '../domain/call.js';
import { TOOL } from '../integrations/retell/functionSchemas.js';
import { fakeGuidedBoostClient, signedPayload, TEST_API_KEY } from '../testing/helpers.js';

/**
 * Phase 3 Stage E — CHAINED end-to-end customer journeys (webhook → tools → end-of-call
 * CRM delivery), each asserting BOTH what the agent is told AND the backend records /
 * CRM payloads. Every assertion is unconditional (no `if (status === 'ok')` guards that
 * could let a broken journey pass vacuously). Covers both live brands, HW and PH.
 */

const SLOT = '2027-03-10T09:30:00.000Z';

type Gb = ReturnType<typeof fakeGuidedBoostClient>;

function call(callId: string) {
  return { call_id: callId, from_number: '+12318310814', to_number: '+12088125606', direction: 'inbound' };
}

async function tool(repo: CallRepository, client: Gb, callId: string, name: string, args: Record<string, unknown>) {
  const { rawBody, signature } = signedPayload({ call: call(callId), name, args }, TEST_API_KEY);
  const r = await processToolRequest({ rawBody, signature, apiKey: TEST_API_KEY, repo, client });
  expect(r.status).toBe('ok'); // strict: a non-ok tool result fails the journey
  if (r.status !== 'ok') throw new Error('unreachable');
  return r.payload;
}

async function webhook(repo: CallRepository, client: Gb, event: string, extra: Record<string, unknown>, callId: string) {
  const now = Date.now();
  const { rawBody, signature } = signedPayload({ event, call: { ...call(callId), ...extra } }, TEST_API_KEY, now);
  const r = await processInboundWebhook({ rawBody, signature, apiKey: TEST_API_KEY, now, repo, crmClient: client });
  expect(r.status).toBe('processed');
}

async function endCall(repo: CallRepository, client: Gb, callId: string) {
  await webhook(repo, client, 'call_ended', { end_timestamp: Date.now(), duration_ms: 125_000 }, callId);
  await webhook(
    repo,
    client,
    'call_analyzed',
    {
      transcript: 'Agent: Hello. Caller: I want to plan a trip.',
      call_analysis: { call_summary: 'Caller planning a Patagonia trip.', user_sentiment: 'Positive' },
    },
    callId,
  );
}

/** A brand-persisted call (brand is resolved once at call start and never overwritten). */
async function startCall(brand: 'HW' | 'PH', callId: string, client: Gb): Promise<CallRepository> {
  const repo = createInMemoryCallRepository();
  await repo.createOrGetInbound({ retellCallId: callId, callerNumber: '+12318310814', brand });
  await webhook(repo, client, 'call_started', { start_timestamp: Date.now() }, callId);
  return repo;
}

describe('Journey — new customer enquiry, end to end (PH brand)', () => {
  it('identify → inquiry → end of call: lead captured, PH attributed everywhere, full CRM note', async () => {
    const identifyInboundCaller = vi.fn().mockResolvedValue({ known: false });
    const submitInboundInquiry = vi
      .fn()
      .mockResolvedValue({ ok: true, lead_id: 'NL-PH-1', created: true, known_person: false });
    const addCallNote = vi.fn().mockResolvedValue(undefined);
    const submitInboundCall = vi.fn().mockResolvedValue({ ok: true, call_id: 'x', created: true });
    const client = fakeGuidedBoostClient({ identifyInboundCaller, submitInboundInquiry, addCallNote, submitInboundCall });
    const repo = await startCall('PH', 'j_new_ph', client);

    const id = await tool(repo, client, 'j_new_ph', TOOL.IDENTIFY_CALLER, {});
    const inq = await tool(repo, client, 'j_new_ph', TOOL.SUBMIT_INQUIRY, {
      name: 'Ada Lovelace',
      destination: 'Patagonia',
      travel_dates: 'March 2027',
      travelers: '2',
    });
    await endCall(repo, client, 'j_new_ph');

    // Agent-facing.
    expect(id['known']).toBe(false);
    expect(inq).toMatchObject({ captured: true, outcome: 'sent', lead_id: 'NL-PH-1' });
    // Brand attribution on every CRM write that carries a brand.
    expect(identifyInboundCaller.mock.calls[0]?.[0]).toMatchObject({ brand: 'PH' });
    expect(submitInboundInquiry.mock.calls[0]?.[0]).toMatchObject({ brand: 'PH', name: 'Ada Lovelace' });
    expect(submitInboundCall.mock.calls[0]?.[0]).toMatchObject({ brand: 'PH', callId: 'j_new_ph' });
    // The end-of-call note lands on the NEW lead and carries the real call content.
    expect(addCallNote).toHaveBeenCalledTimes(1);
    const [noteLead, note] = addCallNote.mock.calls[0] as [string, string];
    expect(noteLead).toBe('NL-PH-1');
    expect(note).toContain('Retell call id: j_new_ph');
    expect(note).toContain('Summary:');
    expect(note).toContain('Caller planning a Patagonia trip.');
    expect(note).toContain('Transcript:');
    expect(note).toMatch(/destination: Patagonia/);
    // Backend record.
    const rec = (await repo.getByRetellCallId('j_new_ph'))!;
    expect(rec.brand).toBe('PH');
    expect(rec.inquiryStatus).toBe(InquiryStatus.SENT);
    expect(rec.leadId).toBe('NL-PH-1');
    expect(rec.crmUpdatedAt).toBeDefined();
    expect(rec.callRecordSentAt).toBeDefined();
  });
});

describe('Journey — booking confirmation tells the agent the RIGHT consultant and time (HW)', () => {
  it('existing guest books: agent gets appointment id, consultant and local time; record + note agree', async () => {
    const identifyInboundCaller = vi.fn().mockResolvedValue({
      known: true,
      verified_by_phone: true,
      has_booking: false,
      person_key: 'phone:+12318310814',
      name: 'Grace Hopper',
      lead: { lead_id: 'L-HW-7', status: 'Open' },
    });
    const bookTeamAppointment = vi
      .fn()
      .mockResolvedValue({ appointmentId: 'A-77', status: 'booked', agentName: 'Raine', startsAt: SLOT });
    const addCallNote = vi.fn().mockResolvedValue(undefined);
    const client = fakeGuidedBoostClient({
      identifyInboundCaller,
      getTeamSlots: vi.fn().mockResolvedValue({ slots: [{ starts_at: SLOT }], mode: 'pool' }),
      bookTeamAppointment,
      addCallNote,
      submitInboundCall: vi.fn().mockResolvedValue({ ok: true }),
    });
    const repo = await startCall('HW', 'j_book_hw', client);

    await tool(repo, client, 'j_book_hw', TOOL.IDENTIFY_CALLER, {});
    const booked = await tool(repo, client, 'j_book_hw', TOOL.BOOK_CONSULTATION, {
      confirmed: true,
      starts_at: SLOT,
      meeting_type: 'phone',
      timezone: 'Europe/London',
    });
    await endCall(repo, client, 'j_book_hw');

    expect(booked).toMatchObject({ booked: true, appointment_id: 'A-77', consultant: 'Raine' });
    // 09:30Z in London (GMT in March before DST) must be read back to the caller as 9:30.
    expect(String(booked['starts_at_local'])).toMatch(/9:30/);
    expect(bookTeamAppointment.mock.calls[0]?.[0]).toMatchObject({ leadId: 'L-HW-7', startsAt: SLOT });
    const rec = (await repo.getByRetellCallId('j_book_hw'))!;
    expect(rec.bookingStatus).toBe(BookingStatus.CONFIRMED);
    expect(rec.appointmentId).toBe('A-77');
    expect(rec.outcome).toBe(CallOutcome.BOOKED);
    const note = (addCallNote.mock.calls[0] as [string, string])[1];
    expect(note).toContain('Booking: CONFIRMED');
    expect(note).toContain('Appointment: A-77');
  });
});

describe('Journey — urgent issue and human escalation (PH brand)', () => {
  it('urgent issue: PH-attributed, urgency urgent, agent told it is escalated', async () => {
    const submitInboundIssue = vi.fn().mockResolvedValue({
      ok: true,
      lead_id: 'L-PH-9',
      alerted: { to: ['owner@ph.example'], cc: ['admin@ph.example'] },
      alert_sent: true,
    });
    const client = fakeGuidedBoostClient({ submitInboundIssue });
    const repo = await startCall('PH', 'j_urgent_ph', client);

    const r = await tool(repo, client, 'j_urgent_ph', TOOL.LOG_ISSUE, {
      issue: 'My flight to Punta Arenas is tomorrow and I have no transfer.',
      urgency: 'urgent',
      kind: 'existing_booking',
    });

    expect(r).toMatchObject({ logged: true, urgent: true, escalated: true });
    expect(submitInboundIssue.mock.calls[0]?.[0]).toMatchObject({
      brand: 'PH',
      urgency: 'urgent',
      kind: 'existing_booking',
      callId: 'j_urgent_ph',
    });
  });

  it('asking for the existing consultant: reassuring reply, wants_consultant routed, flag recorded', async () => {
    const submitInboundIssue = vi
      .fn()
      .mockResolvedValue({ ok: true, alerted: { to: ['owner@ph.example'], cc: [] }, alert_sent: true });
    const client = fakeGuidedBoostClient({ submitInboundIssue });
    const repo = await startCall('PH', 'j_human_ph', client);

    const r = await tool(repo, client, 'j_human_ph', TOOL.LOG_ISSUE, {
      issue: 'I would like to speak to my consultant please.',
      request_existing_consultant: true,
    });

    expect(r['logged']).toBe(true);
    expect(typeof r['message']).toBe('string');
    expect(submitInboundIssue.mock.calls[0]?.[0]).toMatchObject({ kind: 'wants_consultant', brand: 'PH' });
    const rec = (await repo.getByRetellCallId('j_human_ph'))!;
    expect(rec.requestedExistingConsultant).toBe(true);
  });
});
