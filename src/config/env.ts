import 'dotenv/config';
import { z } from 'zod';

/**
 * Environment contract for the Inbound caller service.
 *
 * Mirrors the CallScheduler (outbound) pattern: a single Zod schema validated
 * once at startup, with values deliberately NEVER echoed on failure, and every
 * provider credential OPTIONAL at startup so the HTTP server and health probes
 * boot without secrets. Each integration has a single `require*` enforcement
 * point (below) that fails loudly, naming the missing variable but not its value.
 *
 * Scope for this scaffolding step: Retell (inbound webhook verification) and the
 * Guided Boost API client. No call logic, no database, no AI conversation yet.
 */

/**
 * An optional variable that is absent when unset OR set to an empty string.
 * `.env.example` ships placeholders like `RETELL_API_KEY=`, which dotenv loads
 * as `''`; plain `.optional()` only covers `undefined`, so an empty placeholder
 * would otherwise fail validation and stop the server booting.
 */
function optionalString() {
  return z.preprocess(
    (value) => (typeof value === 'string' && value.trim().length === 0 ? undefined : value),
    z.string().min(1).optional(),
  );
}

/** A boolean flag from an env string: true for 1/true/yes/on (case-insensitive). */
function booleanFlag(defaultValue: boolean) {
  return z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const v = value.trim().toLowerCase();
    if (v === '') return defaultValue;
    return v === '1' || v === 'true' || v === 'yes' || v === 'on';
  }, z.boolean().default(defaultValue));
}

/** Splits a comma-separated list into trimmed, non-empty entries. */
const commaList = z.string().transform((value) =>
  value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0),
);

/** An https base URL with any trailing slash normalised away. */
function httpsBaseUrl(defaultValue: string, field: string) {
  return z
    .string()
    .url(`${field} must be an absolute URL`)
    .default(defaultValue)
    .refine(
      (value) => value.startsWith('https://'),
      `${field} must use https so credentials are never sent in clear text`,
    )
    .transform((value) => value.replace(/\/+$/, ''));
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  PORT: z.coerce.number().int().min(1).max(65535).default(3100),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  /**
   * Comma-separated browser origin allowlist. Empty means "send no cross-origin
   * access headers", the secure default for a server-to-server service. "*" is
   * rejected.
   */
  CORS_ALLOWED_ORIGINS: commaList
    .prefault('')
    .refine(
      (origins) => !origins.includes('*'),
      'CORS_ALLOWED_ORIGINS must not contain "*". List explicit origins instead.',
    ),

  // -------------------------------------------------------------------------
  // Retell (inbound). The webhook is signature-verified with the API key —
  // Retell signs webhooks with your API key; there is no separate webhook
  // secret (confirmed from the CallScheduler implementation / Retell SDK).
  // -------------------------------------------------------------------------

  /**
   * Retell REST API base URL. Must be https so the bearer key is never sent in
   * clear text. Kept here so a future inbound call-control client reuses it.
   */
  RETELL_API_BASE_URL: httpsBaseUrl('https://api.retellai.com', 'RETELL_API_BASE_URL'),

  /**
   * Bearer credential for the Retell API, and the key used to VERIFY inbound
   * webhook signatures. Optional at startup; `requireRetellWebhookKey()` is the
   * single enforcement point. Never logged.
   */
  RETELL_API_KEY: optionalString(),

  /**
   * ZERO-DOWNTIME KEY ROTATION ONLY. The OLD Retell API key, accepted for
   * signature verification (never used for outbound API calls) until
   * `RETELL_API_KEY_PREVIOUS_UNTIL`. Leave unset outside a rotation. Boot fails
   * (value-free error) if it is set without a valid expiry, equals the primary
   * key, or is set without a primary key. Never logged.
   */
  RETELL_API_KEY_PREVIOUS: optionalString(),

  /**
   * ISO-8601 instant WITH an explicit offset (e.g. `2027-01-05T00:00:00Z`) after
   * which `RETELL_API_KEY_PREVIOUS` is ignored. Must be at most
   * RETELL_PREVIOUS_KEY_MAX_WINDOW_MS (14 days) ahead at boot, so a forgotten
   * old key cannot stay valid indefinitely. Not secret.
   */
  RETELL_API_KEY_PREVIOUS_UNTIL: optionalString(),

  /** Id of the configured Retell inbound agent. Informational for now. */
  RETELL_AGENT_ID: optionalString(),

  /** Human-readable agent name, informational only (never sent to the API). */
  RETELL_AGENT_NAME: optionalString(),

  /** Registered Retell inbound number (E.164), when applicable. Informational. */
  RETELL_INBOUND_NUMBER: optionalString(),

  /** Per-request timeout for future Retell API calls. */
  RETELL_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(15_000),

  /**
   * Replay window for inbound webhook signatures, in ms. Matches Retell's SDK
   * default of 5 minutes. A stale timestamp fails verification.
   */
  RETELL_WEBHOOK_REPLAY_WINDOW_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(3_600_000)
    .default(300_000),

  // -------------------------------------------------------------------------
  // Guided Boost (separate repository, integrated over HTTP only). These mirror
  // the CallScheduler Lead API / caller settings so the same authenticated CRM
  // surface can be reused. NO new Guided Boost endpoints are introduced here.
  // -------------------------------------------------------------------------

  /** Guided Boost host serving `/api/crm/*` and `/api/caller/*`. */
  GUIDED_BOOST_BASE_URL: httpsBaseUrl('https://guided-boost.lovable.app', 'GUIDED_BOOST_BASE_URL'),

  /**
   * Sent as the `X-Lead-API-Key` header. Optional so the server boots without
   * it; `requireGuidedBoostApiKey()` is the single enforcement point. Never
   * logged, never included in an error message.
   */
  GUIDED_BOOST_API_KEY: optionalString(),

  /**
   * Fixed write identity, sent on authorised CRM writes as `X-Agent-Email` /
   * `X-Agent-Name`. Not secrets (an address + a label); kept in config so they
   * are not hard-coded.
   */
  GUIDED_BOOST_AGENT_EMAIL: z.string().min(1).default('inbound-caller@himalayanwonders.com'),
  GUIDED_BOOST_AGENT_NAME: z.string().min(1).default('AI Inbound Caller'),

  /**
   * DEFAULT / fallback brand sent to Guided Boost when the dialed number is not in
   * `INBOUND_BRAND_NUMBERS` (e.g. the single-brand phase). Accepts a brand code
   * (HW, TH, PH, AH) or a domain such as `himalayanwonders.com`. Not a secret.
   */
  GUIDED_BOOST_BRAND: z.string().min(1).default('HW'),

  /**
   * Per-number brand mapping: the number the caller DIALED determines the brand.
   * Comma-separated `<e164>=<brand>` pairs, e.g.
   * `+12318310814=HW,+1555XXXXXXX=TH`. Empty = single-brand mode (every call uses
   * GUIDED_BOOST_BRAND). A dialed number not in a non-empty map falls back to the
   * default brand with a warning (never silently a wrong brand; see `resolveBrand`).
   * Not a secret; the caller's own number is NEVER used for brand.
   */
  INBOUND_BRAND_NUMBERS: optionalString(),

  /** Per-request timeout for Guided Boost API calls. */
  GUIDED_BOOST_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(10_000),

  /** Retry budget for a single safe request. 0 disables retries entirely. */
  GUIDED_BOOST_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(3),

  // -------------------------------------------------------------------------
  // Persistence (Neon / Postgres). OPTIONAL: when unset the service uses the
  // in-memory call store (local dev / tests). When set, the Postgres-backed
  // repository is used and migrations run at startup. The value is a secret
  // connection string (contains the password) and is NEVER logged.
  // -------------------------------------------------------------------------
  DATABASE_URL: optionalString(),

  // -------------------------------------------------------------------------
  // CRM delivery recovery sweep. The end-of-call CRM push (lead note + call
  // record) is delivered best-effort from the webhook and driven by persisted
  // completion markers; this periodic sweep re-drives any ANALYZED call whose
  // delivery never completed (crash, restart, or a partial/transient failure
  // after the webhook already returned 200). Only runs when a database is
  // configured (the in-memory store is per-process and not shared anyway).
  // -------------------------------------------------------------------------

  /** Enable the periodic CRM-delivery recovery sweep (only effective with a database). */
  CRM_DELIVERY_SWEEP_ENABLED: booleanFlag(true),

  /** How often the recovery sweep runs. */
  CRM_DELIVERY_SWEEP_INTERVAL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),

  /** Only recover calls idle at least this long, so the sweep never races a live webhook. */
  CRM_DELIVERY_RETRY_AFTER_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),

  /** Max calls recovered per sweep cycle. */
  CRM_DELIVERY_SWEEP_BATCH: z.coerce.number().int().min(1).max(500).default(50),

  /** Lease for the CRM-delivery claim; a crashed holder is reclaimable after this. */
  CRM_DELIVERY_LEASE_MS: z.coerce.number().int().min(10_000).max(1_800_000).default(120_000),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Parses an environment-like object. Exported for tests; application code should
 * use the `env` singleton below.
 */
export function parseEnv(source: NodeJS.ProcessEnv, now: number = Date.now()): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');

    // Values are intentionally omitted so a bad key or URL is never echoed into
    // a log or a crash report.
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  const rotationIssues = [
    ...retellKeyFormatIssues(result.data),
    ...retellKeyRotationIssues(result.data, now),
  ];
  if (rotationIssues.length > 0) {
    // Same value-free style as above: names and rules only, never key material.
    throw new Error(
      `Invalid environment configuration:\n${rotationIssues.map((m) => `  - ${m}`).join('\n')}`,
    );
  }

  return result.data;
}

/** Longest a previous (old) Retell key may remain acceptable: 14 days. */
export const RETELL_PREVIOUS_KEY_MAX_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** ISO-8601 with a mandatory `Z` or `±hh:mm` offset (no ambiguous local times). */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Parses `RETELL_API_KEY_PREVIOUS_UNTIL` to epoch ms, or null when invalid/absent. */
export function parsePreviousKeyUntil(value: string | undefined): number | null {
  if (value === undefined || !ISO_WITH_OFFSET.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Key-material format rules, checked at boot. A Retell key is a single token: any
 * whitespace (a trailing space or newline pasted into the Render dashboard) would
 * silently change the HMAC key, so every signed webhook and tool call would fail
 * with 401 after a rotation. Fail closed at boot instead, naming the variable only.
 */
export function retellKeyFormatIssues(
  source: Pick<Env, 'RETELL_API_KEY' | 'RETELL_API_KEY_PREVIOUS'>,
): string[] {
  const issues: string[] = [];
  for (const name of ['RETELL_API_KEY', 'RETELL_API_KEY_PREVIOUS'] as const) {
    const value = source[name];
    if (value !== undefined && /\s/.test(value)) {
      issues.push(`${name}: must not contain whitespace (check for a pasted trailing space or newline)`);
    }
  }
  return issues;
}

/**
 * Cross-field rules for a key rotation, checked at boot. An already-EXPIRED
 * window is deliberately NOT an error (a restart after the window must not take
 * the service down); the previous key is simply inactive then.
 */
export function retellKeyRotationIssues(
  source: Pick<Env, 'RETELL_API_KEY' | 'RETELL_API_KEY_PREVIOUS' | 'RETELL_API_KEY_PREVIOUS_UNTIL'>,
  now: number = Date.now(),
): string[] {
  const previous = source.RETELL_API_KEY_PREVIOUS;
  if (previous === undefined) return [];

  const issues: string[] = [];
  if (!source.RETELL_API_KEY) {
    issues.push('RETELL_API_KEY_PREVIOUS: set without RETELL_API_KEY (the new primary key)');
  } else if (previous === source.RETELL_API_KEY) {
    issues.push('RETELL_API_KEY_PREVIOUS: must differ from RETELL_API_KEY');
  }
  const until = parsePreviousKeyUntil(source.RETELL_API_KEY_PREVIOUS_UNTIL);
  if (until === null) {
    issues.push(
      'RETELL_API_KEY_PREVIOUS_UNTIL: required with RETELL_API_KEY_PREVIOUS; ISO-8601 with an explicit offset, e.g. 2027-01-05T00:00:00Z',
    );
  } else if (until - now > RETELL_PREVIOUS_KEY_MAX_WINDOW_MS) {
    issues.push('RETELL_API_KEY_PREVIOUS_UNTIL: must be at most 14 days in the future');
  }
  return issues;
}

/**
 * The previous Retell key, ONLY while its rotation window is open; otherwise
 * undefined. Evaluated per request so the key stops verifying at the expiry
 * instant without a restart.
 */
export function activePreviousRetellKey(
  source: Pick<Env, 'RETELL_API_KEY' | 'RETELL_API_KEY_PREVIOUS' | 'RETELL_API_KEY_PREVIOUS_UNTIL'> = env,
  now: number = Date.now(),
): string | undefined {
  const previous = source.RETELL_API_KEY_PREVIOUS;
  if (previous === undefined || previous === source.RETELL_API_KEY) return undefined;
  const until = parsePreviousKeyUntil(source.RETELL_API_KEY_PREVIOUS_UNTIL);
  if (until === null || now >= until) return undefined;
  return previous;
}

/** Value-free rotation status for the startup log (no key material). */
export function retellKeyRotationStatus(
  source: Pick<Env, 'RETELL_API_KEY' | 'RETELL_API_KEY_PREVIOUS' | 'RETELL_API_KEY_PREVIOUS_UNTIL'> = env,
  now: number = Date.now(),
): { previousKeyConfigured: boolean; previousKeyActive: boolean; previousKeyUntil: string | null } {
  return {
    previousKeyConfigured: source.RETELL_API_KEY_PREVIOUS !== undefined,
    previousKeyActive: activePreviousRetellKey(source, now) !== undefined,
    previousKeyUntil: source.RETELL_API_KEY_PREVIOUS_UNTIL ?? null,
  };
}

export const env: Env = parseEnv(process.env);

export const isProduction = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';

/**
 * Whether durable Postgres persistence is enabled. Off in tests (the in-memory
 * store is used for unit tests regardless of a stray DATABASE_URL in the shell),
 * on whenever a connection string is configured.
 */
export const databaseEnabled = Boolean(env.DATABASE_URL) && !isTest;

/**
 * Returns the Postgres connection string, or throws a value-free error. Single
 * enforcement point; the URL (which contains the password) is never echoed.
 */
export function requireDatabaseUrl(source: Env = env): string {
  if (!source.DATABASE_URL) {
    throw new Error('DATABASE_URL is not configured; Postgres persistence is unavailable.');
  }
  return source.DATABASE_URL;
}

/**
 * Returns the Retell key used to verify inbound webhook signatures, or throws a
 * value-free error naming the missing variable. Single enforcement point: the
 * server boots without it, but an attempt to verify a webhook fails loudly here.
 */
export function requireRetellWebhookKey(source: Env = env): string {
  if (!source.RETELL_API_KEY) {
    throw new Error('RETELL_API_KEY is not configured; cannot verify Retell webhook signatures.');
  }
  return source.RETELL_API_KEY;
}

/** The Guided Boost client configuration needed to make authenticated calls. */
export interface GuidedBoostConfig {
  baseUrl: string;
  apiKey: string;
  agentEmail: string;
  agentName: string;
  timeoutMs: number;
  maxRetries: number;
}

/**
 * Resolves the Guided Boost configuration, or throws a value-free error naming
 * the missing API key. The base URL and identities always have defaults, so the
 * key is the only thing that can be missing.
 */
export function requireGuidedBoostConfig(source: Env = env): GuidedBoostConfig {
  if (!source.GUIDED_BOOST_API_KEY) {
    throw new Error(
      'GUIDED_BOOST_API_KEY is not configured. Set it in .env before calling Guided Boost.',
    );
  }
  return {
    baseUrl: source.GUIDED_BOOST_BASE_URL,
    apiKey: source.GUIDED_BOOST_API_KEY,
    agentEmail: source.GUIDED_BOOST_AGENT_EMAIL,
    agentName: source.GUIDED_BOOST_AGENT_NAME,
    timeoutMs: source.GUIDED_BOOST_TIMEOUT_MS,
    maxRetries: source.GUIDED_BOOST_MAX_RETRIES,
  };
}

/** Convenience accessor used by the single Guided Boost key enforcement point. */
export function requireGuidedBoostApiKey(source: Env = env): string {
  return requireGuidedBoostConfig(source).apiKey;
}
