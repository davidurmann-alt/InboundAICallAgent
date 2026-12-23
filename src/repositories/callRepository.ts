import { randomUUID } from 'node:crypto';
import {
  BookingStatus,
  CALL_STATUS_RANK,
  CallOutcome,
  CallStatus,
  CallerType,
  InquiryStatus,
  INQUIRY_REDELIVERY_MAX_AGE_MS,
  ISSUE_REDELIVERY_MAX_AGE_MS,
  ISSUE_REDELIVERY_MAX_ATTEMPTS,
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
  /**
   * Atomically claims the call's ONE consultation booking (Phase 3 BOOK-2): moves
   * `bookingStatus` NONE|FAILED → ATTEMPTED and returns true only for the single winner.
   * A concurrent or later book_consultation sees ATTEMPTED (in flight, or an UNCERTAIN
   * outcome that may already have created the appointment) or CONFIRMED and must not
   * book. Only a DEFINITE failure (FAILED) is claimable again.
   */
  claimBooking(retellCallId: string): Promise<boolean>;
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
   * Atomically claims delivery of ONE issue (keyed by `signature`) within a call — the
   * single decision point for whether a Guided Boost issue POST may happen. The key is
   * `(retell_call_id, signature)`: a genuinely DIFFERENT issue claims independently.
   *
   * `claimed:true` ONLY when no attempt exists yet, or every prior attempt was a DEFINITE
   * non-delivery (`failed`, not sticky-uncertain) and the attempt cap is not reached —
   * i.e. when a POST provably cannot duplicate an issue Guided Boost already created
   * (the endpoint has no idempotency key). Otherwise `claimed:false` with a `refusal`:
   *   * `sent`      — already delivered (terminal).
   *   * `in_flight` — another attempt holds a live lease right now.
   *   * `uncertain` — an earlier attempt MAY have landed (uncertain failure, or a crashed
   *                   / expired in-flight claim, which this call converts to `uncertain`).
   *                   Never re-POSTed — not in-call, not by the sweep.
   *   * `exhausted` — definite rejections have reached the attempt cap.
   */
  claimIssueDelivery(
    retellCallId: string,
    signature: string,
    leaseMs: number,
    payload: IssuePayload,
    now?: number,
  ): Promise<IssueClaimResult>;
  /** Marks an issue delivery as sent (terminal) so no later claim ever re-POSTs it. */
  markIssueDeliverySent(retellCallId: string, signature: string, now?: number): Promise<void>;
  /**
   * Ends an in-flight claim after an UNCERTAIN outcome (timeout / 5xx / unreadable
   * response): marks the row `uncertain` so NO later claim — in-call or sweep — ever
   * re-POSTs it (a re-POST could duplicate the agent email). Keeps the payload for manual
   * review. Only acts on a row still `claimed`, so it never touches a sent row or one
   * another worker already resolved.
   */
  releaseIssueDeliveryLease(retellCallId: string, signature: string): Promise<void>;
  /**
   * Ends an in-flight claim after a DEFINITE non-delivery (4xx / 429 / an `ok:false`
   * body): marks the row `failed` and KEEPS the payload, so a clean retry — in-call or
   * via the durable redelivery sweep — can re-POST with no duplicate risk (the issue was
   * provably never created). Only acts on a row still `claimed`: if another worker has
   * meanwhile marked an expired claim `uncertain`, that conservative state is kept.
   */
  abandonIssueDelivery(retellCallId: string, signature: string): Promise<void>;
  /**
   * Retell call ids of ANALYZED calls whose CRM delivery is incomplete (note or
   * call-record marker still unset) and which have been idle for at least
   * `olderThanMs` — the input to the recovery sweep. Oldest-idle first, capped.
   */
  findCrmDeliveryPending(olderThanMs: number, limit: number, now?: number): Promise<string[]>;
  /**
   * Retell call ids of finished (ENDED/ANALYZED) calls whose in-call inquiry delivery
   * FAILED and is still unsent, idle for at least `olderThanMs` and created within the
   * last {@link INQUIRY_REDELIVERY_MAX_AGE_MS} (so a permanently-failing inquiry ages out
   * rather than retrying forever). Oldest-idle first, capped. Input to the inquiry
   * redelivery sweep, which re-drives the Guided Boost inquiry (retry-safe: the API dedups
   * identical/recent inquiries, so a resend never creates a duplicate lead).
   */
  findFailedInquiries(olderThanMs: number, limit: number, now?: number): Promise<string[]>;
  /**
   * Issue deliveries that are safe to re-POST durably: status `failed` (a DEFINITE
   * non-delivery — never created at Guided Boost), with a persisted payload, idle for at
   * least `olderThanMs`, created within the last {@link ISSUE_REDELIVERY_MAX_AGE_MS}, and
   * under {@link ISSUE_REDELIVERY_MAX_ATTEMPTS} attempts. Oldest-idle first, capped. Input
   * to the issue redelivery sweep. UNCERTAIN outcomes are deliberately excluded (a re-POST
   * could duplicate the agent email, and the endpoint has no idempotency key).
   */
  findRedeliverableIssues(
    olderThanMs: number,
    limit: number,
    now?: number,
  ): Promise<RedeliverableIssue[]>;
  /**
   * Count of issue deliveries that need a human: `uncertain` (may or may not have landed —
   * never auto-retried) plus `failed` ones that have exhausted the attempt cap or aged out
   * of redelivery. Observability for the sweep; never changes state.
   */
  countIssuesNeedingReview(now?: number): Promise<number>;
  /**
   * Moves CRASHED in-flight issue claims — `claimed` rows whose claim is older than
   * `staleMs` (a claim is only ever held across one POST) — to the terminal `uncertain`
   * state, since that POST may have landed. Never POSTs anything. Returns the count.
   */
  reapStaleIssueClaims(staleMs: number, now?: number): Promise<number>;
  recordError(retellCallId: string, note: string): Promise<void>;
  count(): Promise<number>;
}

/** Why an {@link CallRepository.claimIssueDelivery} attempt did not win the claim. */
export type IssueClaimRefusal = 'sent' | 'in_flight' | 'uncertain' | 'exhausted';

/**
 * Outcome of an atomic {@link CallRepository.claimIssueDelivery} attempt. When `claimed`
 * is true THIS caller holds the only claim and may POST; a POST is never permitted when
 * an earlier attempt for the same issue may have landed.
 */
export type IssueClaimResult = { claimed: true } | { claimed: false; refusal: IssueClaimRefusal };

/**
 * The issue payload persisted on the delivery ledger so a failed delivery can be
 * reconstructed and re-POSTed after the call ends or the process restarts. The rest of
 * the Guided Boost request (phone, leadId, email, summary, transcript) is read live from
 * the call record at redelivery time, so only the issue-specific fields are stored here.
 */
export interface IssuePayload {
  issue: string;
  kind: string;
  urgency: string;
}

/** A durably-failed issue delivery that is safe to re-POST. */
export interface RedeliverableIssue extends IssuePayload {
  retellCallId: string;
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
    {
      retellCallId: string;
      status: 'claimed' | 'sent' | 'failed' | 'uncertain';
      claimedAt: number | null;
      attempts: number;
      createdAt: number;
      updatedAt: number;
      /** Sticky: an earlier attempt had an unknown outcome (may have landed). */
      uncertain: boolean;
      issue?: string;
      kind?: string;
      urgency?: string;
    }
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

  // Atomic w.r.t. the event loop: read-decide-write with no intervening await.
  async claimBooking(retellCallId: string): Promise<boolean> {
    const record = this.byRetellId.get(retellCallId);
    if (!record) return false;
    if (
      record.bookingStatus !== BookingStatus.NONE &&
      record.bookingStatus !== BookingStatus.FAILED
    ) {
      return false;
    }
    record.bookingStatus = BookingStatus.ATTEMPTED;
    this.touch(record);
    return true;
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
    payload: IssuePayload,
    now: number = Date.now(),
  ): Promise<IssueClaimResult> {
    const key = `${retellCallId}\u0000${signature}`;
    const existing = this.issueDeliveries.get(key);
    if (!existing) {
      this.issueDeliveries.set(key, {
        retellCallId,
        status: 'claimed',
        claimedAt: now,
        attempts: 1,
        createdAt: now,
        updatedAt: now,
        uncertain: false,
        issue: payload.issue,
        kind: payload.kind,
        urgency: payload.urgency,
      });
      return { claimed: true };
    }
    if (existing.status === 'sent') return { claimed: false, refusal: 'sent' };
    if (existing.status === 'claimed') {
      const leaseLive = existing.claimedAt !== null && existing.claimedAt > now - leaseMs;
      if (leaseLive) return { claimed: false, refusal: 'in_flight' };
      // An expired/crashed in-flight claim: its POST may have landed. Never reclaim it —
      // convert it to the terminal 'uncertain' state (mirrors the Postgres path).
      existing.status = 'uncertain';
      existing.uncertain = true;
      existing.claimedAt = null;
      existing.updatedAt = now;
      return { claimed: false, refusal: 'uncertain' };
    }
    if (existing.uncertain || existing.status === 'uncertain') {
      return { claimed: false, refusal: 'uncertain' };
    }
    // Only a clean DEFINITE rejection ('failed', never uncertain) may be retried, bounded.
    if (existing.attempts >= ISSUE_REDELIVERY_MAX_ATTEMPTS) {
      return { claimed: false, refusal: 'exhausted' };
    }
    existing.status = 'claimed';
    existing.claimedAt = now;
    existing.attempts += 1;
    existing.updatedAt = now;
    // Refresh the payload (identical for the same signature; keeps the row authoritative).
    existing.issue = payload.issue;
    existing.kind = payload.kind;
    existing.urgency = payload.urgency;
    return { claimed: true };
  }

  async markIssueDeliverySent(
    retellCallId: string,
    signature: string,
    now: number = Date.now(),
  ): Promise<void> {
    const key = `${retellCallId}\u0000${signature}`;
    const existing = this.issueDeliveries.get(key);
    if (existing) {
      existing.status = 'sent';
      existing.updatedAt = now;
    }
  }

  async releaseIssueDeliveryLease(retellCallId: string, signature: string): Promise<void> {
    const key = `${retellCallId}\u0000${signature}`;
    const existing = this.issueDeliveries.get(key);
    if (existing && existing.status === 'claimed') {
      existing.status = 'uncertain';
      existing.uncertain = true;
      existing.claimedAt = null;
      existing.updatedAt = Date.now();
    }
  }

  async abandonIssueDelivery(retellCallId: string, signature: string): Promise<void> {
    const key = `${retellCallId}\u0000${signature}`;
    const existing = this.issueDeliveries.get(key);
    if (existing && existing.status === 'claimed') {
      // DEFINITE non-delivery: retain the row + payload (durably redeliverable), do NOT
      // delete — the row is the source of truth for the redelivery sweep.
      existing.status = 'failed';
      existing.claimedAt = null;
      existing.updatedAt = Date.now();
    }
  }

  async findRedeliverableIssues(
    olderThanMs: number,
    limit: number,
    now: number = Date.now(),
  ): Promise<RedeliverableIssue[]> {
    const idleCutoff = now - olderThanMs;
    const minCreated = now - ISSUE_REDELIVERY_MAX_AGE_MS;
    const out: Array<{ row: RedeliverableIssue; updatedAt: number }> = [];
    for (const row of this.issueDeliveries.values()) {
      if (row.status !== 'failed') continue;
      // Never auto-redeliver if ANY earlier attempt may have landed (duplicate risk).
      if (row.uncertain) continue;
      if (row.issue === undefined || row.kind === undefined || row.urgency === undefined) continue;
      if (row.attempts >= ISSUE_REDELIVERY_MAX_ATTEMPTS) continue;
      if (row.createdAt < minCreated) continue;
      if (row.updatedAt > idleCutoff) continue;
      out.push({
        row: {
          retellCallId: row.retellCallId,
          issue: row.issue,
          kind: row.kind,
          urgency: row.urgency,
        },
        updatedAt: row.updatedAt,
      });
    }
    out.sort((a, b) => a.updatedAt - b.updatedAt);
    return out.slice(0, limit).map((o) => o.row);
  }

  async countIssuesNeedingReview(now: number = Date.now()): Promise<number> {
    const minCreated = now - ISSUE_REDELIVERY_MAX_AGE_MS;
    let count = 0;
    for (const row of this.issueDeliveries.values()) {
      if (row.issue === undefined) continue; // pre-L7 rows: no payload, not actionable
      if (row.status === 'uncertain') {
        count += 1;
      } else if (
        row.status === 'failed' &&
        (row.uncertain ||
          row.attempts >= ISSUE_REDELIVERY_MAX_ATTEMPTS ||
          row.createdAt < minCreated)
      ) {
        count += 1;
      }
    }
    return count;
  }

  async reapStaleIssueClaims(staleMs: number, now: number = Date.now()): Promise<number> {
    const cutoff = now - staleMs;
    let reaped = 0;
    for (const row of this.issueDeliveries.values()) {
      if (row.status !== 'claimed' || row.claimedAt === null || row.claimedAt >= cutoff) continue;
      row.status = 'uncertain';
      row.uncertain = true;
      row.claimedAt = null;
      row.updatedAt = now;
      reaped += 1;
    }
    return reaped;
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

  async findFailedInquiries(
    olderThanMs: number,
    limit: number,
    now: number = Date.now(),
  ): Promise<string[]> {
    const cutoff = now - olderThanMs;
    const minCreated = now - INQUIRY_REDELIVERY_MAX_AGE_MS;
    const pending: Array<{ id: string; updatedAt: number }> = [];
    for (const record of this.byRetellId.values()) {
      if (record.status !== CallStatus.ENDED && record.status !== CallStatus.ANALYZED) continue;
      if (record.inquiryStatus !== InquiryStatus.FAILED) continue;
      const createdAt = Date.parse(record.createdAt);
      if (!Number.isNaN(createdAt) && createdAt < minCreated) continue;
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
