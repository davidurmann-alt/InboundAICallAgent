import { describe, expect, it, vi } from 'vitest';
import type * as GbClientModule from '../integrations/guidedBoost/client.js';

/**
 * Phase 3 O1 — every in-call tool must use the INTERACTIVE Guided Boost client (short
 * timeout, no retries). In production no client is injected, so `submit_inquiry` used
 * to fall through to the DEFAULT client (10s timeout, up to 3 retries with backoff,
 * Retry-After honoured up to 60s each) — up to 40s+ of dead air on a live call when the
 * CRM is slow or erroring. A failed inquiry is recovered by the redelivery sweep (FIX-3),
 * so failing fast in-call loses nothing.
 */

// Configure Guided Boost for THIS file before the app modules are imported.
process.env['GUIDED_BOOST_API_KEY'] = 'test-gb-key';
process.env['GUIDED_BOOST_TIMEOUT_MS'] = '10000';
process.env['GUIDED_BOOST_MAX_RETRIES'] = '3';

const constructed: Array<{ timeoutMs?: number; maxRetries?: number } | undefined> = [];
const submitInboundInquiry = vi.fn().mockResolvedValue({ ok: true, lead_id: 'L1', created: true });

vi.mock('../integrations/guidedBoost/client.js', async (importOriginal) => {
  const real = await importOriginal<typeof GbClientModule>();
  class SpyClient {
    constructor(options?: { config?: { timeoutMs?: number; maxRetries?: number } }) {
      constructed.push(options?.config);
    }
    submitInboundInquiry = submitInboundInquiry;
  }
  return { ...real, GuidedBoostClient: SpyClient };
});

const { processToolRequest } = await import('./inboundTools.service.js');
const { createInMemoryCallRepository } = await import('../repositories/callRepository.js');
const { TOOL } = await import('../integrations/retell/functionSchemas.js');
const { signedPayload, TEST_API_KEY } = await import('../testing/helpers.js');

describe('O1 — in-call submit_inquiry uses the interactive client (no dead air)', () => {
  it('the client that sends the inquiry has the 8s timeout and NO retries', async () => {
    const repo = createInMemoryCallRepository();
    await repo.createOrGetInbound({ retellCallId: 'c_o1', callerNumber: '+12318310814' });
    const { rawBody, signature } = signedPayload(
      {
        call: { call_id: 'c_o1', from_number: '+12318310814' },
        name: TOOL.SUBMIT_INQUIRY,
        args: { name: 'Ada', destination: 'Patagonia' },
      },
      TEST_API_KEY,
    );

    // No client injected — exactly the production path.
    const r = await processToolRequest({ rawBody, signature, apiKey: TEST_API_KEY, repo });

    expect(r.status).toBe('ok');
    expect(submitInboundInquiry).toHaveBeenCalledTimes(1);
    expect(constructed.length).toBeGreaterThan(0);
    for (const cfg of constructed) {
      expect(cfg?.timeoutMs).toBe(8_000);
      expect(cfg?.maxRetries).toBe(0);
    }
  });
});
