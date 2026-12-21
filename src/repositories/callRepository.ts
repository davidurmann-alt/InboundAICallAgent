import { randomUUID } from 'node:crypto';
import {
  BookingStatus,
  CALL_STATUS_RANK,
  CallOutcome,
  CallStatus,
  CallerType,
  InquiryStatus,
  Urgency,
  type CallRecord,
  type CallStatusName,
  type CollectedInfo,
  type LifecycleEntry,
  type LifecycleEventName,
} from '../domain/call.js';
import { databaseEnabled, env } from '../config/env.js';
import { PostgresCallRepository } from './postgresCallRepository.js';

/**
 * Inbound call store.
 *
 * The interface is ASYNC so it can be backed by Postgres (the production store)
 * or by the in-memory implementation below (unit tests, and local dev without a
 * DATABASE_URL). All reads and writes return promises; callers await them. The
 * contract is identical across implementations, which is what the test suite
 * verifies.
 *
 * The lead binding is always taken server-side from the Retell `call_id`; a lead
 * id supplied by the model is only ever a hint.
 */
export interface CallRepository {
  createOrGetInbound(input: CreateInboundInput): Promise<CallRecord>;
  getByRetellCallId(retellCallId: string): Promise<CallRecord | undefined>;
  getById(id: string): Promise<CallRecord | undefined>;
  update(retellCallId: string, patch: CallRecordPatch): Promise<CallRecord | undefined>;
  advanceStatus(retellCallId: string, status: CallStatusName): Promise<CallRecord | undefined>;
  recordLifecycle(
    retellCallId: string,
    event: LifecycleEventName,
    detail?: Record<string, unknown>,
  ): Promise<CallRecord | undefined>;
  mergeCollectedInfo(
    retellCallId: string,
    info: Partial<CollectedInfo>,
  ): Promise<CallRecord | undefined>;
  /** Returns true the FIRST time an event key is seen; false on every repeat. */
  markEventProcessed(retellCallId: string, eventKey: string): Promise<boolean>;
  /**
   * Atomically claims CRM delivery for a call. Returns true when THIS caller now
   * holds the claim — either no claim existed, or the previous holder's lease has
   * expired (so a crashed delivery is reclaimable). A concurrent caller gets false
   * and stands down, which serializes the non-idempotent CRM note POST.
   */
  claimCrmDelivery(retellCallId: string, leaseMs: number, now?: number): Promise<boolean>;
  /** Releases a held CRM-delivery claim once a delivery attempt finishes. */
  releaseCrmDelivery(retellCallId: string): Promise<void>;
  /**
   * Atomically claims delivery of ONE issue (keyed by `signature`) within a call, so
   * a repeated or concurrent `log_issue` for the SAME issue does not POST twice. The
   * key is `(retell_call_id, signature)`: a genuinely DIFFERENT issue has a different
   * signature and claims independently. Returns `claimed:true` when THIS caller may
   * now POST — because no prior attempt existed, or a previous holder's lease expired
   * or was released. A live claim or a completed send returns `claimed:false`, and the
   * caller stands down without POSTing. `possibleDuplicate:true` flags that an earlier
   * attempt for this signature already ran (a reclaimed lease): since the Guided Boost
   * issue endpoint is single-shot with no dedup key, that earlier attempt MAY already
   * have created the issue + emailed, so re-sending risks a duplicate notification.
   */
  claimIssueDelivery(
    retellCallId: string,
    signature: string,
    leaseMs: number,
    now?: number,
  ): Promise<IssueClaimResult>;
  /** Marks an issue delivery as sent (terminal) so no later claim ever re-POSTs it. */
  markIssueDeliverySent(retellCallId: string, signature: string, now?: number): Promise<void>;
  /**
   * Frees an issue-delivery lease after an UNCERTAIN outcome (timeout / 5xx /
   * unreadable response), KEEPING the attempt record so the next claim is flagged
   * `possibleDuplicate`. Never touches a row already marked sent.
   */
  releaseIssueDeliveryLease(retellCallId: string, signature: string): Promise<void>;
  /**
   * Forgets an issue-delivery attempt after a DEFINITE non-delivery (4xx / 429 / an
   * `ok:false` body) so a clean retry can POST fresh with no duplicate risk. Never
   * touches a row already marked sent.
   */
  abandonIssueDelivery(retellCallId: string, signature: string): Promise<void>;
  /**
   * Retell call ids of ANALYZED calls whose CRM delivery is incomplete (note or
   * call-record marker still unset) and which have been idle for at least
   * `olderThanMs` — the input to the recovery sweep. Oldest-idle first, capped.
   */
  findCrmDeliveryPending(olderThanMs: number, limit: number, now?: number): Promise<string[]>;
  recordError(retellCallId: string, note: string): Promise<void>;
  count(): Promise<number>;
}

/** Outcome of an atomic {@link CallRepository.claimIssueDelivery} attempt. */
export interface IssueClaimResult {
  /** True when THIS caller now holds the claim and may POST the issue. */
  claimed: boolean;
  /**
   * True only when `claimed` and a prior attempt for the same signature existed (a
   * reclaimed lease). The earlier POST may have reached Guided Boost, so re-sending
   * risks a duplicate agent notification — the caller should record a possible dup.
   */
  possibleDuplicate: boolean;
}

export interface CreateInboundInput {
  retellCallId: string;
  agentId?: string | undefined;
  direction?: string | undefined;
  inboundNumber?: string | undefined;
  callerNumber?: string | undefined;
  /**
   * The brand for the call, resolved by the caller via `resolveBrand()` from the
   * dialled number. Persisted once (set on first creation, not overwritten).
   * Defaults to `GUIDED_BOOST_BRAND` when the caller does not supply one.
   */
  brand?: string | undefined;
}

/** A shallow patch of a subset of mutable call fields. */
export type CallRecordPatch = Partial<
  Pick<
    CallRecord,
    | 'agentId'
    | 'inboundNumber'
    | 'callerNumber'
    | 'outcome'
    | 'callerType'
    | 'leadId'
    | 'personKey'
    | 'leadCreated'
    | 'startedAt'
    | 'endedAt'
    | 'durationMs'
    | 'transcript'
    | 'summary'
    | 'sentiment'
    | 'disconnectionReason'
    | 'recordingUrl'
    | 'bookingStatus'
    | 'appointmentId'
    | 'bookingFailureReason'
    | 'consultationRequested'
    | 'requestedExistingConsultant'
    | 'inquiryStatus'
    | 'urgency'
    | 'leadResolved'
    | 'hasExistingConsultation'
    | 'ownerEmail'
    | 'ownerName'
    | 'crmUpdatedAt'
    | 'callRecordSentAt'
  >
>;

/**
 * In-memory inbound call store. Authoritative for unit tests and used as the
 * local-dev fallback when no DATABASE_URL is set. State lives in process memory
 * (does not survive a restart, not shared across instances) — which is exactly
 * why production uses the Postgres implementation instead.
 */
/* eslint-disable @typescript-eslint/require-await --
   These methods are intentionally async to implement the async CallRepository
   interface; the in-memory store simply has no awaitable work to do. */
class InMemoryCallRepository implements CallRepository {
  private readonly byRetellId = new Map<string, CallRecord>();
  private readonly byId = new Map<string, CallRecord>();
  // Per-(call, issue-signature) delivery ledger, mirroring the Postgres
  // `inbound_issue_deliveries` table. Key: `${retellCallId}\u0000${signature}`.
  private readonly issueDeliveries = new Map<
    string,
    { status: 'claimed' | 'sent'; claimedAt: number | null; attempts: number }
  >();

  async createOrGetInbound(input: CreateInboundInput): Promise<CallRecord> {
    const existing = this.byRetellId.get(input.retellCallId);
    if (existing) {
      // Fill in fields that may only now be known, without overwriting good data.
      if (input.agentId && !existing.agentId) existing.agentId = input.agentId;
      if (input.inboundNumber && !existing.inboundNumber)
        existing.inboundNumber = input.inboundNumber;
      if (input.callerNumber && !existing.callerNumber) existing.callerNumber = input.callerNumber;
      if (input.direction) existing.direction = input.direction;
      this.touch(existing);
      return existing;
    }

    const now = new Date().toISOString();
    const record: CallRecord = {
      id: randomUUID(),
      retellCallId: input.retellCallId,
      ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
      direction: input.direction ?? 'inbound',
      ...(input.inboundNumber === undefined ? {} : { inboundNumber: input.inboundNumber }),
      ...(input.callerNumber === undefined ? {} : { callerNumber: input.callerNumber }),
      // Brand is resolved once at creation; falls back to the default brand when
      // the caller does not supply one (e.g. tests, or no dialled number available).
      brand: input.brand ?? env.GUIDED_BOOST_BRAND,
      status: CallStatus.RECEIVED,
      outcome: CallOutcome.UNKNOWN,
      callerType: CallerType.UNKNOWN,
      leadCreated: false,
      bookingStatus: BookingStatus.NONE,
      consultationRequested: false,
      requestedExistingConsultant: false,
      inquiryStatus: InquiryStatus.NONE,
      urgency: Urgency.NORMAL,
      leadResolved: false,
      hasExistingConsultation: false,
      collectedInfo: {},
      lifecycle: [],
      processedEventKeys: [],
      errors: [],
      createdAt: now,
      updatedAt: now,
    };
    this.byRetellId.set(record.retellCallId, record);
    this.byId.set(record.id, record);
    return record;
  }

  async getByRetellCallId(retellCallId: string): Promise<CallRecord | undefined> {
    return this.byRetellId.get(retellCallId);
  }

  async getById(id: string): Promise<CallRecord | undefined> {
    return this.byId.get(id);
  }

  async update(retellCallId: string, patch: CallRecordPatch): Promise<CallRecord | undefined> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return undefined;
    Object.assign(record, patch);
    this.touch(record);
    return record;
  }

  /** Moves status forward only; never downgrades on a late/duplicate webhook. */
  async advanceStatus(
    retellCallId: string,
    status: CallStatusName,
  ): Promise<CallRecord | undefined> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return undefined;
    if (CALL_STATUS_RANK[status] >= CALL_STATUS_RANK[record.status]) {
      record.status = status;
      this.touch(record);
    }
    return record;
  }

  async recordLifecycle(
    retellCallId: string,
    event: LifecycleEventName,
    detail?: Record<string, unknown>,
  ): Promise<CallRecord | undefined> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return undefined;
    const entry: LifecycleEntry = {
      event,
      at: new Date().toISOString(),
      ...(detail === undefined ? {} : { detail }),
    };
    record.lifecycle.push(entry);
    this.touch(record);
    return record;
  }

  async mergeCollectedInfo(
    retellCallId: string,
    info: Partial<CollectedInfo>,
  ): Promise<CallRecord | undefined> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return undefined;
    for (const [key, value] of Object.entries(info)) {
      // Do not overwrite an existing value with an empty one.
      if (value === undefined || value === null || value === '') continue;
      (record.collectedInfo as Record<string, unknown>)[key] = value;
    }
    this.touch(record);
    return record;
  }

  async markEventProcessed(retellCallId: string, eventKey: string): Promise<boolean> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return false;
    if (record.processedEventKeys.includes(eventKey)) return false;
    record.processedEventKeys.push(eventKey);
    this.touch(record);
    return true;
  }

  // Atomic w.r.t. the event loop: the check-and-set runs with no intervening await,
  // so two concurrently-awaited claims resolve to exactly one winner.
  async claimCrmDelivery(
    retellCallId: string,
    leaseMs: number,
    now: number = Date.now(),
  ): Promise<boolean> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return false;
    const claimedAt = record.crmDeliveryClaimedAt
      ? Date.parse(record.crmDeliveryClaimedAt)
      : Number.NaN;
    const held = !Number.isNaN(claimedAt) && claimedAt > now - leaseMs;
    if (held) return false;
    record.crmDeliveryClaimedAt = new Date(now).toISOString();
    this.touch(record);
    return true;
  }

  async releaseCrmDelivery(retellCallId: string): Promise<void> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return;
    delete record.crmDeliveryClaimedAt;
    this.touch(record);
  }

  // Atomic w.r.t. the event loop: the whole read-decide-write runs with no intervening
  // await, so two concurrently-awaited claims for one signature yield one winner.
  async claimIssueDelivery(
    retellCallId: string,
    signature: string,
    leaseMs: number,
    now: number = Date.now(),
  ): Promise<IssueClaimResult> {
    const key = `${retellCallId}\u0000${signature}`;
    const existing = this.issueDeliveries.get(key);
    if (!existing) {
      this.issueDeliveries.set(key, { status: 'claimed', claimedAt: now, attempts: 1 });
      return { claimed: true, possibleDuplicate: false };
    }
    if (existing.status === 'sent') return { claimed: false, possibleDuplicate: false };
    const leaseLive = existing.claimedAt !== null && existing.claimedAt > now - leaseMs;
    if (leaseLive) return { claimed: false, possibleDuplicate: false };
    // Reclaim an expired or released lease. A prior attempt existed, so flag a possible
    // duplicate — the earlier POST may have reached Guided Boost.
    existing.status = 'claimed';
    existing.claimedAt = now;
    existing.attempts += 1;
    return { claimed: true, possibleDuplicate: true };
  }

  async markIssueDeliverySent(
    retellCallId: string,
    signature: string,
    _now: number = Date.now(),
  ): Promise<void> {
    const key = `${retellCallId}\u0000${signature}`;
    const existing = this.issueDeliveries.get(key);
    if (existing) existing.status = 'sent';
  }

  async releaseIssueDeliveryLease(retellCallId: string, signature: string): Promise<void> {
    const key = `${retellCallId}\u0000${signature}`;
    const existing = this.issueDeliveries.get(key);
    if (existing && existing.status !== 'sent') existing.claimedAt = null;
  }

  async abandonIssueDelivery(retellCallId: string, signature: string): Promise<void> {
    const key = `${retellCallId}\u0000${signature}`;
    const existing = this.issueDeliveries.get(key);
    if (existing && existing.status !== 'sent') this.issueDeliveries.delete(key);
  }

  async findCrmDeliveryPending(
    olderThanMs: number,
    limit: number,
    now: number = Date.now(),
  ): Promise<string[]> {
    const cutoff = now - olderThanMs;
    const pending: Array<{ id: string; updatedAt: number }> = [];
    for (const record of this.byRetellId.values()) {
      if (record.status !== CallStatus.ANALYZED) continue;
      const complete =
        record.crmUpdatedAt !== undefined && record.callRecordSentAt !== undefined;
      if (complete) continue;
      const updatedAt = Date.parse(record.updatedAt);
      if (!Number.isNaN(updatedAt) && updatedAt > cutoff) continue;
      pending.push({ id: record.retellCallId, updatedAt });
    }
    pending.sort((a, b) => a.updatedAt - b.updatedAt);
    return pending.slice(0, limit).map((p) => p.id);
  }

  async recordError(retellCallId: string, note: string): Promise<void> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return;
    record.errors.push(`${new Date().toISOString()} ${note}`);
    this.touch(record);
  }

  async count(): Promise<number> {
    return this.byRetellId.size;
  }

  private touch(record: CallRecord): void {
    record.updatedAt = new Date().toISOString();
  }
}
/* eslint-enable @typescript-eslint/require-await */

/**
 * Process-wide singleton. Postgres in the real application (when DATABASE_URL is
 * configured), in-memory for tests and local dev. Services may still be handed an
 * explicit repository (dependency injection) — this is only the default.
 */
export const callRepository: CallRepository = databaseEnabled
  ? new PostgresCallRepository()
  : new InMemoryCallRepository();

/** Exposed for tests that need a fresh, isolated in-memory store. */
export function createInMemoryCallRepository(): CallRepository {
  return new InMemoryCallRepository();
}
