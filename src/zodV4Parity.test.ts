import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { parseEnv } from './config/env.js';
import { leadDetailSchema } from './integrations/guidedBoost/schemas.js';
import {
  functionRequestSchema,
  identifyCallerArgsSchema,
} from './integrations/retell/functionSchemas.js';

/**
 * Zod 3 -> 4 migration parity (GHSA-mrhx-c7xc-m3w5: zod < 4.6.6 can exhaust memory
 * validating oversized constrained collections). Pins the behaviours Zod 4 changed so
 * the upgrade cannot silently tighten or loosen validation of Retell / Guided Boost input.
 */

describe('zod version', () => {
  it('resolves a zod release that contains the GHSA-mrhx-c7xc-m3w5 fix (>= 4.6.6)', () => {
    const require = createRequire(import.meta.url);
    const { version } = JSON.parse(readFileSync(require.resolve('zod/package.json'), 'utf8')) as {
      version: string;
    };
    const [major, minor, patch] = version.split('.').map((part) => Number.parseInt(part, 10));
    expect(major).toBe(4);
    expect((minor ?? 0) * 1000 + (patch ?? 0)).toBeGreaterThanOrEqual(6 * 1000 + 6);
  });
});

describe('Zod 4: two-argument z.record keeps accepting Retell tool payloads', () => {
  it('args as an object, metadata and dynamic variables as string-keyed records', () => {
    const result = functionRequestSchema.safeParse({
      name: 'identify_caller',
      call: { call_id: 'call_1', metadata: { brand: 'hw' }, retell_llm_dynamic_variables: { a: 1 } },
      args: { phone_number: '+15005550006' },
    });
    expect(result.success).toBe(true);
  });

  it('args as a JSON string are still accepted (union order unchanged)', () => {
    const result = functionRequestSchema.safeParse({ call: { call_id: 'c' }, arguments: '{"x":1}' });
    expect(result.success).toBe(true);
    expect(result.data?.arguments).toBe('{"x":1}');
  });

  it('a Guided Boost lead detail with record-typed captured/current/overrides parses', () => {
    const result = leadDetailSchema.safeParse({ captured: { a: 1 }, current: {}, overrides: { b: null } });
    expect(result.success).toBe(true);
  });
});

describe('Zod 4: caller-provided email validation is unchanged (identify_caller)', () => {
  // Verified identical to zod 3.25 on a 24-address corpus during the migration.
  it.each([
    'guest@example.com',
    'First.Last@Example.co.uk',
    'first+tag@gmail.com',
    "o'brien@example.ie",
    ' padded@example.com ',
    'first.last+promo@mail.patagonia-hero.com',
  ])('accepts %j', (email) => {
    expect(identifyCallerArgsSchema.safeParse({ email }).success).toBe(true);
  });

  it.each(['x@localhost', 'dou..ble@example.com', '.lead@example.com', 'user@example', 'üser@example.com'])(
    'rejects %j',
    (email) => {
      expect(identifyCallerArgsSchema.safeParse({ email }).success).toBe(false);
    },
  );

  it('trims before storing the email', () => {
    expect(identifyCallerArgsSchema.parse({ email: ' guest@example.com ' }).email).toBe('guest@example.com');
  });
});

describe('Zod 4: transformed env defaults still go through the transform (.prefault)', () => {
  it('CORS_ALLOWED_ORIGINS defaults to an empty list and still rejects "*"', () => {
    expect(parseEnv({}).CORS_ALLOWED_ORIGINS).toEqual([]);
    expect(() => parseEnv({ CORS_ALLOWED_ORIGINS: 'https://a.test,*' })).toThrow(/CORS_ALLOWED_ORIGINS/);
  });
});
