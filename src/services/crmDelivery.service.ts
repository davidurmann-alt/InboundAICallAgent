import { logger } from '../lib/logger.js';
import type { GuidedBoostClient } from '../integrations/guidedBoost/client.js';
import type { CallRepository } from '../repositories/callRepository.js';
import { finalizeCrmUpdate, type CrmUpdateDeps } from './crmUpdate.service.js';
import { sendCallRecord } from './callRecord.service.js';
import { submitInquiry } from './inquiry.service.js';

/**
 * Durable, recoverable, concurrency-safe delivery of the end-of-call CRM push: the
 * lead call note (API: notes) and the inbound-call record (API 4).
 *
 * This is driven by the two PERSISTED completion markers (`crmUpdatedAt`,
 * `callRecordSentAt`) rather than the per-event idempotency guard. That decoupling
 * is the fix for the `call_analyzed` crash window: previously the event was marked
 * processed BEFORE delivery, so a crash in that window let a webhook retry skip
 * delivery forever. Now:
 *
 *   - a crash after the event mark no longer skips delivery — the next webhook retry
 *     (or the sweep) re-drives this and the markers tell it exactly what remains;
 *   - a normal duplicate webhook is a no-op (both markers set → return);
 *   - a partial success (one marker set) completes the other half on the next run;
 *   - CONCURRENT deliveries are serialized by an atomic lease claim, so two in-flight
 *     deliveries never both POST the non-idempotent note (at-most-once under races).
 *
 * Delivery semantics across a CRASH are AT-LEAST-ONCE, not exactly-once: the Guided
 * Boost notes endpoint is not idempotent and has no dedup key, and the note's
 * completion marker is written only AFTER the POST returns 200. If the process
 * crashes in that window the note was delivered but unmarked, and recovery resends
 * it — one possible duplicate. We prefer that to losing the note, and make it
 * observable: a crashed holder leaves its lease un-released (the `finally` never
 * runs), so when a later delivery RECLAIMS a stale lease with the note still
 * unmarked, we pass `recoveredFromInterruption` to `finalizeCrmUpdate`, which records
 * a `CRM_NOTE_POSSIBLE_DUPLICATE` event before resending. A clean failure releases
 * the lease, so ordinary retries are never mis-flagged. The call-record step
 * (`submitInboundCall`, API 4) is an idempotent upsert keyed by call_id, so its
 * resend is harmless.
 *
 * Never throws: the underlying deliveries are each non-fatal and self-guarded.
 */

export interface CrmDeliveryDeps {
  /** Injected for tests; otherwise each delivery builds its own Guided Boost client. */
  client?: GuidedBoostClient;
  /** Claim lease: a crashed holder's claim is reclaimable after this. */
  leaseMs?: number;
  /** Injected for deterministic tests. */
  now?: number;
}

/** Default claim lease — comfortably longer than a delivery's worst-case duration. */
const DEFAULT_LEASE_MS = 120_000;

export type DeliverResult =
  | { delivered: true }
  | { delivered: false; skipped: 'no_record' | 'already_done' | 'claim_held' };

export async function deliverInboundCrm(
  retellCallId: string,
  repo: CallRepository,
  deps: CrmDeliveryDeps = {},
): Promise<DeliverResult> {
  const record = await repo.getByRetellCallId(retellCallId);
  if (!record) return { delivered: false, skipped: 'no_record' };

  // Fast path: already fully delivered (the normal duplicate webhook). No claim, no
  // CRM call — so a duplicate never re-sends the note or the call record.
  if (record.crmUpdatedAt !== undefined && record.callRecordSentAt !== undefined) {
    return { delivered: false, skipped: 'already_done' };
  }

  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const now = deps.now ?? Date.now();

  // Detect recovery of a CRASHED in-flight attempt: a clean failure releases the lease
  // in `finally`, so only a crash leaves `crmDeliveryClaimedAt` set. If that prior
  // claim is already expired (reclaimable) AND the note is still unmarked, the crashed
  // attempt may have reached the non-idempotent note POST — so this resend could
  // duplicate it. We still resend (never lose the note) but flag it as possible.
  const priorClaimMs = record.crmDeliveryClaimedAt
    ? Date.parse(record.crmDeliveryClaimedAt)
    : Number.NaN;
  const reclaimedStaleAttempt =
    !Number.isNaN(priorClaimMs) &&
    priorClaimMs <= now - leaseMs &&
    record.crmUpdatedAt === undefined;

  const claimed = await repo.claimCrmDelivery(retellCallId, leaseMs, deps.now);
  if (!claimed) {
    // Another delivery holds a live claim; it will finish, or its lease expires and a
    // later retry/sweep reclaims. This is what prevents a duplicate note under
    // concurrent webhook deliveries.
    return { delivered: false, skipped: 'claim_held' };
  }

  const noteSub: CrmUpdateDeps = {
    ...(deps.client ? { client: deps.client } : {}),
    ...(reclaimedStaleAttempt ? { recoveredFromInterruption: true } : {}),
  };
  const recordSub = deps.client ? { client: deps.client } : {};
  try {
    // Order preserved: the lead call note first, then the call-level record. Each is
    // self-guarded by its own completion marker, so a prior partial success is not
    // repeated.
    await finalizeCrmUpdate(retellCallId, repo, noteSub);
    await sendCallRecord(retellCallId, repo, recordSub);
    return { delivered: true };
  } finally {
    // Release so a partial failure retries promptly on the next trigger instead of
    // waiting out the lease. On full success the completion markers gate re-entry.
    await repo.releaseCrmDelivery(retellCallId);
  }
}

export interface CrmDeliverySweepOptions {
  /** Only consider calls idle for at least this long, to avoid racing a live webhook. */
  olderThanMs?: number;
  /** Max calls to recover per sweep. */
  limit?: number;
  now?: number;
}

/**
 * Recovery sweep: finds ANALYZED calls whose CRM delivery never completed — a crash,
 * a process restart, or a partial/transient failure AFTER the webhook already
 * returned 200 (so Retell will not retry it) — and re-drives delivery. Idempotent
 * and bounded; never throws. This is the backstop that turns best-effort webhook
 * delivery into eventual delivery.
 */
export async function sweepPendingCrmDeliveries(
  repo: CallRepository,
  deps: CrmDeliveryDeps = {},
  options: CrmDeliverySweepOptions = {},
): Promise<{ attempted: number; delivered: number }> {
  const olderThanMs = options.olderThanMs ?? 60_000;
  const limit = options.limit ?? 50;
  let attempted = 0;
  let delivered = 0;

  try {
    const pending = await repo.findCrmDeliveryPending(olderThanMs, limit, options.now);
    for (const retellCallId of pending) {
      attempted += 1;
      try {
        const result = await deliverInboundCrm(retellCallId, repo, deps);
        if (result.delivered) delivered += 1;
      } catch (error) {
        logger.error({ retellCallId, err: errName(error) }, 'crm delivery sweep: item failed');
      }
    }
    if (attempted > 0) logger.info({ attempted, delivered }, 'crm delivery sweep complete');
  } catch (error) {
    // Surface the message, not just the name: the previous `name`-only log rendered
    // every failure as the useless string "error", hiding a deterministic query bug.
    logger.error({ err: errInfo(error) }, 'crm delivery sweep: query failed');
  }

  return { attempted, delivered };
}

/**
 * Recovery sweep for FAILED in-call inquiries (finding F2).
 *
 * A `submit_inquiry` that failed during the call (CRM down / timeout / transient) leaves
 * `inquiryStatus = FAILED` with the inquiry retained locally. Nothing re-sends it: the CRM
 * delivery path (above) re-drives only the end-of-call note + call-record, and if the call
 * never obtained a lead, the end-of-call note is skipped (`no_lead`) and its completion
 * marker is set anyway — so the captured NEW LEAD would be lost to the CRM entirely.
 *
 * This re-drives `submitInquiry`, which is retry-safe: the Guided Boost inquiry API dedups
 * identical/recent inquiries (within ~30 min) and treats `created:false` as success, so a
 * resend never creates a duplicate lead. On success `submitInquiry` flips the record to
 * `inquiryStatus = SENT` (and adopts the returned lead), so the call drops out of the sweep.
 * A permanently-failing inquiry ages out after `INQUIRY_REDELIVERY_MAX_AGE_MS` (see the
 * repository query) rather than retrying forever. Bounded, idle-gated, and never throws.
 */
export async function sweepFailedInquiries(
  repo: CallRepository,
  deps: { client?: GuidedBoostClient } = {},
  options: CrmDeliverySweepOptions = {},
): Promise<{ attempted: number; delivered: number }> {
  const olderThanMs = options.olderThanMs ?? 60_000;
  const limit = options.limit ?? 50;
  let attempted = 0;
  let delivered = 0;

  try {
    const pending = await repo.findFailedInquiries(olderThanMs, limit, options.now);
    for (const retellCallId of pending) {
      attempted += 1;
      try {
        const result = await submitInquiry(
          retellCallId,
          repo,
          deps.client ? { client: deps.client } : {},
        );
        if (result.outcome === 'sent') delivered += 1;
      } catch (error) {
        logger.error({ retellCallId, err: errName(error) }, 'inquiry redelivery sweep: item failed');
      }
    }
    if (attempted > 0) logger.info({ attempted, delivered }, 'inquiry redelivery sweep complete');
  } catch (error) {
    logger.error({ err: errInfo(error) }, 'inquiry redelivery sweep: query failed');
  }

  return { attempted, delivered };
}

function errName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function errInfo(error: unknown): { name: string; message: string } | 'unknown' {
  return error instanceof Error ? { name: error.name, message: error.message } : 'unknown';
}
