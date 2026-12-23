import { describe, expect, it } from 'vitest';
import { processInboundWebhook } from './inboundWebhook.service.js';
import { processToolRequest } from './inboundTools.service.js';
import { createInMemoryCallRepository } from '../repositories/callRepository.js';
import {
  matchRetellSignature,
  verifyRetellSignature,
} from '../integrations/retell/webhookVerify.js';
import {
  activePreviousRetellKey,
  parseEnv,
  retellKeyRotationIssues,
  retellKeyRotationStatus,
} from '../config/env.js';
import { fakeGuidedBoostClient, signedPayload } from '../testing/helpers.js';

/**
 * Zero-downtime Retell API-key rotation (dual-key signature verification) for
 * BOTH inbound entry points: the lifecycle/inbound webhook and the agent tools.
 */

const NEW_KEY = 'retell-new-key-never-real';
const OLD_KEY = 'retell-old-key-never-real';
const ROGUE_KEY = 'retell-unknown-key';
const NOW = 1_760_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

const started = (key: string, ts = NOW) =>
  signedPayload(
    {
      event: 'call_started',
      call: { call_id: 'call_rot_1', direction: 'inbound', from_number: '+12318310814' },
    },
    key,
    ts,
  );

describe('matchRetellSignature (inbound copy)', () => {
  const keys = { primary: NEW_KEY, previous: OLD_KEY };

  it('reproduction: the single-key verifier rejects an OLD-key signature', () => {
    const { rawBody, signature } = started(OLD_KEY);
    expect(verifyRetellSignature(rawBody, NEW_KEY, signature, { now: NOW })).toBe(false);
  });

  it('reports primary / previous / null', () => {
    const a = started(NEW_KEY);
    const b = started(OLD_KEY);
    const c = started(ROGUE_KEY);
    expect(matchRetellSignature(a.rawBody, a.signature, keys, { now: NOW })).toBe('primary');
    expect(matchRetellSignature(b.rawBody, b.signature, keys, { now: NOW })).toBe('previous');
    expect(matchRetellSignature(c.rawBody, c.signature, keys, { now: NOW })).toBeNull();
  });

  it('keeps the replay window for the previous slot', () => {
    const stale = started(OLD_KEY, NOW - 6 * 60 * 1000);
    expect(matchRetellSignature(stale.rawBody, stale.signature, keys, { now: NOW })).toBeNull();
  });
});

describe('rotation configuration (inbound boot validation)', () => {
  const base = { RETELL_API_KEY: NEW_KEY };

  it('accepts a valid window and activates the previous key', () => {
    const env = parseEnv(
      { ...base, RETELL_API_KEY_PREVIOUS: OLD_KEY, RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + DAY) },
      NOW,
    );
    expect(activePreviousRetellKey(env, NOW)).toBe(OLD_KEY);
    expect(activePreviousRetellKey(env, NOW + DAY)).toBeUndefined();
  });

  it.each([
    ['missing expiry', { RETELL_API_KEY_PREVIOUS: OLD_KEY }],
    ['local-time expiry', { RETELL_API_KEY_PREVIOUS: OLD_KEY, RETELL_API_KEY_PREVIOUS_UNTIL: '2025-10-10T00:00' }],
    ['expiry > 14 days', { RETELL_API_KEY_PREVIOUS: OLD_KEY, RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + 15 * DAY) }],
    ['previous == primary', { RETELL_API_KEY_PREVIOUS: NEW_KEY, RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + DAY) }],
  ])('refuses to boot on %s, without echoing keys', (_label, extra) => {
    let message = '';
    try {
      parseEnv({ ...base, ...extra }, NOW);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/RETELL_API_KEY_PREVIOUS/);
    expect(message).not.toContain(NEW_KEY);
    expect(message).not.toContain(OLD_KEY);
  });

  it('an expired window boots (restart-safe) with the previous key inactive', () => {
    const env = parseEnv(
      { ...base, RETELL_API_KEY_PREVIOUS: OLD_KEY, RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW - 1) },
      NOW,
    );
    expect(retellKeyRotationIssues(env, NOW)).toEqual([]);
    expect(retellKeyRotationStatus(env, NOW)).toEqual({
      previousKeyConfigured: true,
      previousKeyActive: false,
      previousKeyUntil: iso(NOW - 1),
    });
  });
});

describe('processInboundWebhook — dual key', () => {
  const run = (signKey: string, previousApiKey: string | undefined) => {
    const { rawBody, signature } = started(signKey);
    return processInboundWebhook({
      rawBody,
      signature,
      apiKey: NEW_KEY,
      previousApiKey,
      now: NOW,
      repo: createInMemoryCallRepository(),
      crmClient: fakeGuidedBoostClient(),
    });
  };

  it('accepts NEW and (active) OLD keys', async () => {
    expect((await run(NEW_KEY, OLD_KEY)).status).toBe('processed');
    expect((await run(OLD_KEY, OLD_KEY)).status).toBe('processed');
  });

  it('rejects OLD once the previous key is not active, and unknown keys always', async () => {
    expect((await run(OLD_KEY, undefined)).status).toBe('unauthorized');
    expect((await run(ROGUE_KEY, OLD_KEY)).status).toBe('unauthorized');
  });
});

describe('processToolRequest — dual key', () => {
  const run = (signKey: string, previousApiKey: string | undefined) => {
    const { rawBody, signature } = signedPayload(
      { call: { call_id: 'call_rot_2', from_number: '+12318310814' }, name: 'no_such_tool', args: {} },
      signKey,
      NOW,
    );
    return processToolRequest({
      rawBody,
      signature,
      apiKey: NEW_KEY,
      previousApiKey,
      now: NOW,
      repo: createInMemoryCallRepository(),
      client: fakeGuidedBoostClient(),
    });
  };

  it('authenticates an OLD-key tool call while the previous key is active', async () => {
    expect((await run(OLD_KEY, OLD_KEY)).status).not.toBe('unauthorized');
  });

  it('rejects an OLD-key tool call without an active previous key', async () => {
    expect((await run(OLD_KEY, undefined)).status).toBe('unauthorized');
  });

  it('authenticates a NEW-key tool call', async () => {
    expect((await run(NEW_KEY, OLD_KEY)).status).not.toBe('unauthorized');
  });
});

describe('key format (inbound boot validation): no whitespace in key material', () => {
  it.each([
    ['trailing newline on the primary', { RETELL_API_KEY: `${NEW_KEY}\n` }, /RETELL_API_KEY: must not contain whitespace/],
    ['leading space on the primary', { RETELL_API_KEY: ` ${NEW_KEY}` }, /RETELL_API_KEY: must not contain whitespace/],
    ['inner tab on the primary', { RETELL_API_KEY: 'retell-new\tkey' }, /RETELL_API_KEY: must not contain whitespace/],
    [
      'CRLF on the previous key',
      { RETELL_API_KEY: NEW_KEY, RETELL_API_KEY_PREVIOUS: `${OLD_KEY}\r\n`, RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + DAY) },
      /RETELL_API_KEY_PREVIOUS: must not contain whitespace/,
    ],
  ])('refuses to boot on %s, naming the variable but never echoing the key', (_label, extra, rule) => {
    let message = '';
    try {
      parseEnv(extra, NOW);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(rule);
    expect(message).not.toContain(NEW_KEY);
    expect(message).not.toContain(OLD_KEY);
    expect(message).not.toContain('retell-new');
  });

  it('still boots with clean keys (primary only, and primary + previous)', () => {
    expect(() => parseEnv({ RETELL_API_KEY: NEW_KEY }, NOW)).not.toThrow();
    expect(() =>
      parseEnv(
        { RETELL_API_KEY: NEW_KEY, RETELL_API_KEY_PREVIOUS: OLD_KEY, RETELL_API_KEY_PREVIOUS_UNTIL: iso(NOW + DAY) },
        NOW,
      ),
    ).not.toThrow();
  });

  it('a whitespace-only value still means "unset" (unchanged behaviour)', () => {
    const env = parseEnv({ RETELL_API_KEY: NEW_KEY, RETELL_API_KEY_PREVIOUS: '   ' }, NOW);
    expect(env.RETELL_API_KEY_PREVIOUS).toBeUndefined();
  });
});
