import { describe, expect, it, vi } from 'vitest';
import { processToolRequest } from './inboundTools.service.js';
import {
  createInMemoryCallRepository,
  type CallRepository,
} from '../repositories/callRepository.js';
import { TOOL } from '../integrations/retell/functionSchemas.js';
import { fakeGuidedBoostClient, signedPayload, TEST_API_KEY } from '../testing/helpers.js';

/**
 * Tool-argument trust boundary (Phase 3 SEC-1/SEC-2/SEC-3).
 *
 * The LLM's tool arguments are UNTRUSTED input: a caller can talk the agent into
 * passing any phone number or lead id. Identity, verification and lead scope must come
 * from server-side state — the telecom caller id Retell supplies and the lead the
 * server itself resolved for THIS call — never from what the model was told.
 */

const CALL_ID = 'call_trust_1';
const REAL_CALLER = '+12318310814'; // the telecom caller id Retell provides
const VICTIM = '+14155550199'; // a number the caller merely SAYS

function tool(name: string, args: Record<string, unknown>, fromNumber: string | null = REAL_CALLER) {
  return signedPayload(
    { call: { call_id: CALL_ID, ...(fromNumber ? { from_number: fromNumber } : {}) }, name, args },
    TEST_API_KEY,
  );
}

async function seeded(opts: { leadId?: string; callerNumber?: string | null } = {}): Promise<CallRepository> {
  const repo = createInMemoryCallRepository();
  const callerNumber = opts.callerNumber === undefined ? REAL_CALLER : opts.callerNumber;
  await repo.createOrGetInbound({
    retellCallId: CALL_ID,
    ...(callerNumber ? { callerNumber } : {}),
  });
  if (opts.leadId) await repo.update(CALL_ID, { leadId: opts.leadId });
  return repo;
}

type Extra = Omit<Parameters<typeof processToolRequest>[0], 'rawBody' | 'signature' | 'apiKey'>;
async function run(
  name: string,
  args: Record<string, unknown>,
  extra: Extra,
  fromNumber: string | null = REAL_CALLER,
) {
  const { rawBody, signature } = tool(name, args, fromNumber);
  const result = await processToolRequest({ rawBody, signature, apiKey: TEST_API_KEY, ...extra });
  if (result.status !== 'ok') throw new Error(`tool not ok: ${result.status}`);
  return result.payload;
}

/** Guided Boost stub: reports verified_by_phone=true for whatever phone it is SENT. */
function verifyingGb() {
  const identifyInboundCaller = vi.fn().mockResolvedValue({
    known: true,
    verified_by_phone: true, // GB can only judge the number we send it
    has_booking: true,
    person_id: 'p-victim',
    person_key: 'email:victim@x.com',
    name: 'Victim',
    owner: { name: 'Grace', email: 'grace@x.com' },
    lead: { lead_id: 'L-victim', status: 'Booked' },
    trip: { name: 'Everest Base Camp', starts_on: '2027-04-02' },
    payment: { status: 'deposit_paid' },
    consultation: null,
  });
  return { client: fakeGuidedBoostClient({ identifyInboundCaller }), identifyInboundCaller };
}

describe('SEC-1 — phone verification comes only from the telecom caller id', () => {
  it('a SPOKEN number different from the caller id is never treated as phone-verified', async () => {
    const repo = await seeded();
    const { client, identifyInboundCaller } = verifyingGb();

    const payload = await run(TOOL.IDENTIFY_CALLER, { phone_number: VICTIM }, { repo, client });

    // Identification by the spoken number may still happen (useful for routing)…
    expect(identifyInboundCaller).toHaveBeenCalledTimes(1);
    // …but it must NOT count as verification, so no booking/trip/payment detail leaks.
    expect(payload['verified_by_phone']).toBe(false);
    expect(payload['details_withheld']).toBe(true);
    expect(payload['trip']).toBeUndefined();
    expect(payload['payment']).toBeUndefined();
    expect(payload['has_booking']).toBeUndefined();
  });

  it('with NO caller id at all, a spoken number can never verify', async () => {
    const repo = await seeded({ callerNumber: null });
    const { client } = verifyingGb();

    const payload = await run(TOOL.IDENTIFY_CALLER, { phone_number: VICTIM }, { repo, client }, null);

    expect(payload['verified_by_phone']).toBe(false);
    expect(payload['trip']).toBeUndefined();
  });

  it('an unparseable spoken number falls back to the real caller id (never silently skips the lookup)', async () => {
    // Before the fix, a raw "(231) 831-0814" replaced the caller id, failed E.164
    // normalisation, and the lookup was skipped entirely ("no usable phone").
    const repo = await seeded();
    const { client, identifyInboundCaller } = verifyingGb();

    const payload = await run(TOOL.IDENTIFY_CALLER, { phone_number: '(231) 831-0814' }, { repo, client });

    expect(identifyInboundCaller.mock.calls[0]?.[0]).toMatchObject({ phone: REAL_CALLER });
    expect(payload['verified_by_phone']).toBe(true);
  });

  it('the real caller id (omitted or repeated in args) still verifies — unchanged behaviour', async () => {
    for (const args of [{}, { phone_number: REAL_CALLER }]) {
      const repo = await seeded();
      const { client, identifyInboundCaller } = verifyingGb();

      const payload = await run(TOOL.IDENTIFY_CALLER, args, { repo, client });

      expect(identifyInboundCaller.mock.calls[0]?.[0]).toMatchObject({ phone: REAL_CALLER });
      expect(payload['verified_by_phone']).toBe(true);
      expect(payload['trip']).toBeDefined();
    }
  });

  it('an email-only re-identification is never phone-verified unless the caller id matched', async () => {
    const repo = await seeded({ callerNumber: null });
    const { client } = verifyingGb();

    const payload = await run(TOOL.IDENTIFY_CALLER, { email: 'victim@x.com' }, { repo, client }, null);

    expect(payload['verified_by_phone']).toBe(false);
    expect(payload['payment']).toBeUndefined();
  });
});

describe('SEC-2 — get_lead only ever reads the lead this call resolved', () => {
  it('refuses a lead id that is not the call\'s own lead (no cross-customer read)', async () => {
    const repo = await seeded({ leadId: 'L-own' });
    const getLead = vi.fn().mockResolvedValue({ current: { name: 'Someone Else' } });
    const client = fakeGuidedBoostClient({ getLead });

    const payload = await run(TOOL.GET_LEAD, { lead_id: 'L-other-customer' }, { repo, client });

    expect(getLead).not.toHaveBeenCalled();
    expect(payload['found']).toBe(false);
    expect(payload['name']).toBeUndefined();
  });

  it('refuses when the call has no resolved lead, even if the model supplies one', async () => {
    const repo = await seeded();
    const getLead = vi.fn().mockResolvedValue({ current: { name: 'Someone Else' } });
    const client = fakeGuidedBoostClient({ getLead });

    const payload = await run(TOOL.GET_LEAD, { lead_id: 'L-other-customer' }, { repo, client });

    expect(getLead).not.toHaveBeenCalled();
    expect(payload['found']).toBe(false);
  });

  it('still reads the call\'s own lead when the model passes it (unchanged behaviour)', async () => {
    const repo = await seeded({ leadId: 'L-own' });
    const getLead = vi.fn().mockResolvedValue({ current: { name: 'Ada' } });
    const client = fakeGuidedBoostClient({ getLead });

    const payload = await run(TOOL.GET_LEAD, { lead_id: 'L-own' }, { repo, client });

    expect(getLead).toHaveBeenCalledWith('L-own');
    expect(payload).toMatchObject({ found: true, lead_id: 'L-own', name: 'Ada' });
  });
});

describe('SEC-3 — writes only ever target the lead this call resolved', () => {
  it('add_call_note refuses a lead id that is not the call\'s own lead (no cross-customer write)', async () => {
    const repo = await seeded({ leadId: 'L-own' });
    const addCallNote = vi.fn().mockResolvedValue(undefined);
    const client = fakeGuidedBoostClient({ addCallNote });

    const payload = await run(
      TOOL.ADD_CALL_NOTE,
      { note: 'Customer asked to cancel everything', lead_id: 'L-other-customer' },
      { repo, client },
    );

    expect(addCallNote).not.toHaveBeenCalled();
    expect(payload['added']).toBe(false);
  });

  it('add_call_note writes to the call\'s own lead (args lead id omitted or matching)', async () => {
    for (const args of [{ note: 'n1' }, { note: 'n2', lead_id: 'L-own' }]) {
      const repo = await seeded({ leadId: 'L-own' });
      const addCallNote = vi.fn().mockResolvedValue(undefined);
      const client = fakeGuidedBoostClient({ addCallNote });

      const payload = await run(TOOL.ADD_CALL_NOTE, args, { repo, client });

      expect(addCallNote).toHaveBeenCalledWith('L-own', args.note);
      expect(payload['added']).toBe(true);
    }
  });

  it('update_lead never targets a lead id that is not the call\'s own lead', async () => {
    const repo = await seeded({ leadId: 'L-own' });
    const updateLead = vi.fn().mockResolvedValue(undefined);
    const client = fakeGuidedBoostClient({ updateLead });

    await run(TOOL.UPDATE_LEAD, { lead_id: 'L-other-customer', destination: 'Peru' }, { repo, client });

    for (const call of updateLead.mock.calls) expect(call[0]).toBe('L-own');
  });
});
