import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as EnvModule from '../config/env.js';

/**
 * Controller wiring for key rotation: both inbound Retell routes must pass the
 * ACTIVE (expiry-filtered) previous key to the service.
 */

const rotation = vi.hoisted(() => ({ until: '' }));
vi.mock('../config/env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof EnvModule>();
  return {
    ...actual,
    env: {
      ...actual.env,
      RETELL_API_KEY: 'new-key',
      RETELL_API_KEY_PREVIOUS: 'old-key',
      get RETELL_API_KEY_PREVIOUS_UNTIL() {
        return rotation.until;
      },
    },
  };
});

const processInboundWebhook = vi
  .fn<(...args: unknown[]) => Promise<unknown>>()
  .mockResolvedValue({ status: 'unauthorized' });
vi.mock('../services/inboundWebhook.service.js', () => ({
  processInboundWebhook: (...args: unknown[]) => processInboundWebhook(...args),
}));
const processToolRequest = vi
  .fn<(...args: unknown[]) => Promise<unknown>>()
  .mockResolvedValue({ status: 'unauthorized' });
vi.mock('../services/inboundTools.service.js', () => ({
  processToolRequest: (...args: unknown[]) => processToolRequest(...args),
}));

const { retellWebhookController } = await import('./retellWebhook.controller.js');
const { retellFunctionsController } = await import('./retellFunctions.controller.js');

function fakeReqRes(): { req: Request; res: Response } {
  const req = { body: Buffer.from('{}'), header: () => 'v=1,d=00' } as unknown as Request;
  const res = {
    status() {
      return this;
    },
    json() {
      return this;
    },
    end() {
      return this;
    },
  } as unknown as Response;
  return { req, res };
}

async function hitBoth(): Promise<Array<{ apiKey: unknown; previousApiKey: unknown }>> {
  const a = fakeReqRes();
  await retellWebhookController(a.req, a.res);
  const b = fakeReqRes();
  await retellFunctionsController(b.req, b.res);
  return [
    processInboundWebhook.mock.calls[0]![0] as { apiKey: unknown; previousApiKey: unknown },
    processToolRequest.mock.calls[0]![0] as { apiKey: unknown; previousApiKey: unknown },
  ];
}

afterEach(() => {
  processInboundWebhook.mockClear();
  processToolRequest.mockClear();
});

describe('inbound Retell controllers — previous-key wiring', () => {
  it('pass the previous key while the window is open', async () => {
    rotation.until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    for (const arg of await hitBoth()) {
      expect(arg.apiKey).toBe('new-key');
      expect(arg.previousApiKey).toBe('old-key');
    }
  });

  it('pass NO previous key once the window has expired', async () => {
    rotation.until = new Date(Date.now() - 1000).toISOString();
    for (const arg of await hitBoth()) {
      expect(arg.apiKey).toBe('new-key');
      expect(arg.previousApiKey).toBeUndefined();
    }
  });
});
