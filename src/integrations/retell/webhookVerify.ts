import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies a Retell webhook signature.
 *
 * Reused verbatim (pattern) from the CallScheduler outbound service, which in
 * turn is a faithful reimplementation of the official Retell SDK's
 * `symmetric.verify` (retell-sdk v6.2.6, `lib/webhook_auth.js`):
 *
 *   - The `x-retell-signature` header has the form `v=<timestamp>,d=<hexdigest>`.
 *   - The digest is HMAC-SHA256, hex-encoded (64 chars), keyed by the Retell
 *     **API key** (there is no separate webhook secret), over the string
 *     `<rawBody><timestamp>` — the exact raw request body concatenated with the
 *     timestamp from the header.
 *   - There is a built-in replay window: the header timestamp must be within
 *     `timeoutMs` (default 5 minutes) of now.
 *   - Comparison is constant-time.
 *
 * Fails closed: any parse failure, a bad digest length, a stale timestamp, or a
 * mismatch returns `false`. The raw body MUST be the exact bytes Retell sent —
 * re-serialised JSON will not verify.
 */
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const SHA256_HEX_LENGTH = 64;
const SIGNATURE_FORMAT = /^v=(\d+),d=([0-9a-f]+)$/i;

export interface VerifyOptions {
  /** Injected for tests; defaults to Date.now(). */
  now?: number;
  /** Replay window in ms; defaults to 5 minutes (the SDK default). */
  timeoutMs?: number;
}

export function verifyRetellSignature(
  rawBody: string,
  apiKey: string,
  signature: string,
  options: VerifyOptions = {},
): boolean {
  if (!apiKey || !signature) return false;

  const match = SIGNATURE_FORMAT.exec(signature);
  if (!match) return false;

  const poststamp = Number(match[1]);
  const digestHex = match[2]!.toLowerCase();

  if (digestHex.length !== SHA256_HEX_LENGTH) return false;

  const now = options.now ?? Date.now();
  const timeout = options.timeoutMs ?? FIVE_MINUTES_MS;

  if (
    !Number.isSafeInteger(poststamp) ||
    !Number.isFinite(now) ||
    timeout < 0 ||
    Math.abs(now - poststamp) > timeout
  ) {
    return false;
  }

  // Keyed by the API key, over rawBody + the timestamp (as the SDK does).
  const expectedHex = createHmac('sha256', apiKey)
    .update(rawBody + String(poststamp))
    .digest('hex');

  const expected = Buffer.from(expectedHex, 'hex');
  const provided = Buffer.from(digestHex, 'hex');

  // Length guard before timingSafeEqual (it throws on mismatched lengths).
  if (expected.length !== provided.length) return false;

  return timingSafeEqual(expected, provided);
}

/** Which configured key verified a request. Logged; the key itself never is. */
export type RetellKeySlot = 'primary' | 'previous';

/**
 * The keys a Retell signature may be verified against.
 *
 * `previous` exists ONLY for zero-downtime API-key rotation: while the webhook
 * badge is moved from the old key to the new one, Retell may sign with either.
 * Callers must pass `previous` only while its configured rotation window is open
 * (see `activePreviousRetellKey` in config/env.ts) — this function does not
 * know about expiry.
 */
export interface RetellVerificationKeys {
  primary: string;
  previous?: string | undefined;
}

/**
 * Dual-key verification: returns the slot whose key verified the signature, or
 * `null` (fail closed). The primary key is always tried first; the previous key
 * is tried only when it is present and differs from the primary. Each attempt is
 * the full constant-time `verifyRetellSignature` (replay window included).
 */
export function matchRetellSignature(
  rawBody: string,
  signature: string,
  keys: RetellVerificationKeys,
  options: VerifyOptions = {},
  verify: typeof verifyRetellSignature = verifyRetellSignature,
): RetellKeySlot | null {
  if (verify(rawBody, keys.primary, signature, options)) return 'primary';
  if (
    keys.previous !== undefined &&
    keys.previous.length > 0 &&
    keys.previous !== keys.primary &&
    verify(rawBody, keys.previous, signature, options)
  ) {
    return 'previous';
  }
  return null;
}
