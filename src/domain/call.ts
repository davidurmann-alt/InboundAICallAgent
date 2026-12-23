/**
 * Core domain types for an inbound call.
 *
 * This service owns the TELEPHONY / call side only. Guided Boost remains the
 * system of record for leads, people, bookings and ownership; the fields below
 * hold just enough to run and later debug a single inbound call.
 */

/**
 * The lifecycle timeline recorded for every inbound call. These are REAL system
 * events — each one is appended only when it actually happens, so the timeline is
 * an honest audit trail, never a fabricated sequence.
 */
export const LifecycleEvent = {
  INBOUND_RECEIVED: 'INBOUND_RECEIVED',
  CALL_STARTED: 'CALL_STARTED',
  CALLER_IDENTIFIED: 'CALLER_IDENTIFIED',
  NEW_CALLER: 'NEW_CALLER',
  EXISTING_CALLER: 'EXISTING_CALLER',
  LEAD_RESOLVED: 'LEAD_RESOLVED',
  LEAD_RESOLUTION_FAILED: 'LEAD_RESOLUTION_FAILED',
  LEAD_CREATED: 'LEAD_CREATED',
  LEAD_CAPTURED: 'LEAD_CAPTURED',
  CONVERSATION_ACTIVE: 'CONVERSATION_ACTIVE',
  TOOL_CALLED: 'TOOL_CALLED',
  CONSULTATION_REQUESTED: 'CONSULTATION_REQUESTED',
  BOOKING_ATTEMPTED: 'BOOKING_ATTEMPTED',
  BOOKING_CONFIRMED: 'BOOKING_CONFIRMED',
  BOOKING_FAILED: 'BOOKING_FAILED',
  CONSULTATION_BOOKED: 'CONSULTATION_BOOKED',
  CONSULTATION_NOT_BOOKED: 'CONSULTATION_NOT_BOOKED',
  EXISTING_LEAD_ISSUE: 'EXISTING_LEAD_ISSUE',
  URGENT_ESCALATION: 'URGENT_ESCALATION',
  CALL_ENDED: 'CALL_ENDED',
  CALL_ANALYZED: 'CALL_ANALYZED',
  CRM_UPDATED: 'CRM_UPDATED',
  CRM_UPDATE_FAILED: 'CRM_UPDATE_FAILED',
  /**
   * A call note was re-sent while recovering a crashed in-flight delivery. The
   * Guided Boost notes endpoint is not idempotent and exposes no dedup key, so the
   * interrupted earlier attempt MAY already have created the note: this records that
   * a duplicate note is possible for this call (the note carries the Retell call id
   * for reconciliation). Delivery is at-least-once by design — never dropped.
   */
  CRM_NOTE_POSSIBLE_DUPLICATE: 'CRM_NOTE_POSSIBLE_DUPLICATE',
  /**
   * A second log_issue for the SAME issue (same kind + urgency + text) arrived during
   * one call while an earlier submission was still in flight or already sent. It was
   * deduplicated — no second Guided Boost issue was POSTed and no duplicate agent
   * notification was sent.
   */
  ISSUE_DEDUPLICATED: 'ISSUE_DEDUPLICATED',
  /**
   * LEGACY — no longer emitted. Before L7-A an issue was re-POSTed after an UNCERTAIN
   * earlier attempt and this flagged the possible duplicate. Uncertain deliveries are now
   * never re-sent (see ISSUE_RETRY_SUPPRESSED); the name is kept so historical trace rows
   * still read correctly.
   */
  ISSUE_POSSIBLE_DUPLICATE: 'ISSUE_POSSIBLE_DUPLICATE',
  /**
   * A `log_issue` for an issue already attempted in this call was NOT sent to Guided
   * Boost: either an earlier attempt's outcome is UNCERTAIN (timeout / 5xx / unreadable
   * body / crashed or expired in-flight POST — it may already have created the issue and
   * emailed the agent, and the endpoint has no idempotency key), or definite rejections
   * have reached the attempt cap. Detail `reason`: `uncertain_prior_attempt` |
   * `attempts_exhausted`. The issue stays on record for manual review.
   */
  ISSUE_RETRY_SUPPRESSED: 'ISSUE_RETRY_SUPPRESSED',
  /**
   * The durable redelivery sweep re-POSTed an issue AFTER the call, because its last
   * attempt was a DEFINITE non-delivery (Guided Boost provably never created it) and no
   * earlier attempt had an uncertain outcome. Detail carries the outcome. Uncertain
   * deliveries are never redelivered this way (the issue endpoint has no idempotency key).
   */
  ISSUE_REDELIVERY_ATTEMPTED: 'ISSUE_REDELIVERY_ATTEMPTED',
  CALL_COMPLETED: 'CALL_COMPLETED',
  ERROR: 'ERROR',
} as const;

export type LifecycleEventName = (typeof LifecycleEvent)[keyof typeof LifecycleEvent];

/** Internal status of the inbound call as a whole. */
export const CallStatus = {
  RECEIVED: 'RECEIVED',
  IN_PROGRESS: 'IN_PROGRESS',
  ENDED: 'ENDED',
  ANALYZED: 'ANALYZED',
  FAILED: 'FAILED',
} as const;

export type CallStatusName = (typeof CallStatus)[keyof typeof CallStatus];

/** Order used to prevent a late/duplicate webhook from downgrading status. */
export const CALL_STATUS_RANK: Record<CallStatusName, number> = {
  RECEIVED: 0,
  IN_PROGRESS: 1,
  ENDED: 2,
  ANALYZED: 3,
  // FAILED is terminal but orthogonal; treated as high so it is not downgraded.
  FAILED: 3,
};

/** Who the caller turned out to be after Guided Boost lookup. */
export const CallerType = {
  EXISTING_LEAD: 'EXISTING_LEAD',
  EXISTING_CUSTOMER: 'EXISTING_CUSTOMER',
  UNKNOWN: 'UNKNOWN',
} as const;

export type CallerTypeName = (typeof CallerType)[keyof typeof CallerType];

/** Business outcome of the inbound call. Defaults to UNKNOWN — never guessed. */
export const CallOutcome = {
  BOOKED: 'BOOKED',
  INFORMATION_PROVIDED: 'INFORMATION_PROVIDED',
  CALLBACK_REQUESTED: 'CALLBACK_REQUESTED',
  NOT_INTERESTED: 'NOT_INTERESTED',
  NO_BOOKING: 'NO_BOOKING',
  VOICEMAIL: 'VOICEMAIL',
  FAILED: 'FAILED',
  UNKNOWN: 'UNKNOWN',
} as const;

export type CallOutcomeName = (typeof CallOutcome)[keyof typeof CallOutcome];

/** Booking delivery state for the call. */
export const BookingStatus = {
  NONE: 'NONE',
  ATTEMPTED: 'ATTEMPTED',
  CONFIRMED: 'CONFIRMED',
  FAILED: 'FAILED',
} as const;

export type BookingStatusName = (typeof BookingStatus)[keyof typeof BookingStatus];

/** Delivery state of the captured inquiry to the new-lead API. */
export const InquiryStatus = {
  NONE: 'NONE',
  /** Captured on the call record but not sent (API disabled/unconfigured). */
  CAPTURED: 'CAPTURED',
  /** Sent to the new-lead API and accepted. */
  SENT: 'SENT',
  /** Send attempted and failed; retained locally for follow-up. */
  FAILED: 'FAILED',
} as const;

export type InquiryStatusName = (typeof InquiryStatus)[keyof typeof InquiryStatus];

/**
 * How long after a call was first created the inquiry-redelivery sweep keeps retrying a
 * FAILED in-call inquiry. A permanently-failing inquiry ages out of the sweep after this
 * (it stays FAILED locally and visible in the trace) instead of retrying forever or
 * starving the per-sweep limit. 24 hours.
 */
export const INQUIRY_REDELIVERY_MAX_AGE_MS = 86_400_000;

/**
 * How long after a call was created the issue-redelivery sweep keeps re-driving a
 * DEFINITELY-failed `log_issue` delivery (a definite non-delivery is safe to re-POST —
 * Guided Boost provably never created the issue). After this it ages out and is surfaced
 * for manual review instead of retrying forever. 24 hours. Uncertain outcomes are NEVER
 * auto-retried (the issue endpoint has no idempotency key, so a re-POST could duplicate
 * the agent email) — they go straight to the review-needed state.
 */
export const ISSUE_REDELIVERY_MAX_AGE_MS = 86_400_000;

/**
 * Hard cap on the number of delivery attempts (in-call + durable redeliveries) for one
 * issue signature. Once reached the issue is no longer auto-redelivered and is surfaced
 * for manual review — a bound so a persistently-rejecting issue cannot be retried forever.
 */
export const ISSUE_REDELIVERY_MAX_ATTEMPTS = 8;

/**
 * A `claimed` issue-delivery row older than this is a CRASHED in-flight attempt: a claim
 * is held only across one Guided Boost POST (seconds; the client times out far sooner),
 * never across the call. The sweep moves such rows to the terminal `uncertain` state (the
 * POST may have landed) so they are surfaced for review and never auto-re-POSTed. 10 min —
 * far beyond the 60s claim lease, so an in-flight attempt is never reaped.
 */
export const ISSUE_STALE_CLAIM_MS = 10 * 60_000;

/** How urgent the caller's issue is (existing-caller flow). */
export const Urgency = {
  NORMAL: 'NORMAL',
  URGENT: 'URGENT',
} as const;

export type UrgencyName = (typeof Urgency)[keyof typeof Urgency];

/** The ONLY supported consultation channels. Arbitrary values are rejected. */
export const MEETING_TYPES = ['phone', 'whatsapp', 'video'] as const;
export type MeetingType = (typeof MEETING_TYPES)[number];

export function isMeetingType(value: unknown): value is MeetingType {
  return typeof value === 'string' && (MEETING_TYPES as readonly string[]).includes(value);
}

/** One entry on a call's lifecycle timeline. */
export interface LifecycleEntry {
  event: LifecycleEventName;
  at: string;
  /** Non-PII structured context: ids, flags, statuses. Never phone/email/transcript. */
  detail?: Record<string, unknown>;
}

/**
 * Information collected from the caller during the conversation. Every field is
 * optional — the caller is never forced through a questionnaire.
 */
export interface CollectedInfo {
  name?: string;
  email?: string;
  destination?: string;
  travelDates?: string;
  travelers?: string;
  interests?: string;
  budget?: string;
  travelStyle?: string;
  /** The caller's actual inquiry / request in their own words. */
  inquiry?: string;
  consultationPreference?: MeetingType;
  notes?: string;
  timezone?: string;
}

/** The full in-service record of one inbound call. */
export interface CallRecord {
  /** Internal id, generated when the inbound call is first seen. */
  id: string;
  /** Retell's call id. Unique; the idempotency key for webhooks and tools. */
  retellCallId: string;
  agentId?: string;
  direction: string;
  /** The service's own inbound number that was dialled (Retell `to_number`). */
  inboundNumber?: string;
  /** The caller's number (Retell `from_number`), E.164 when valid. Sensitive. */
  callerNumber?: string;
  /**
   * The brand for this call, resolved ONCE from the dialled `inboundNumber` at
   * record creation and persisted. This is the source of truth for the brand sent
   * on every Guided Boost request for the call — services read it rather than
   * re-resolving from the number on each tool call.
   */
  brand: string;

  status: CallStatusName;
  outcome: CallOutcomeName;

  callerType: CallerTypeName;
  leadId?: string;
  personKey?: string;
  /** True when THIS call created the lead in Guided Boost. */
  leadCreated: boolean;

  startedAt?: string;
  endedAt?: string;
  durationMs?: number;

  transcript?: string;
  summary?: string;
  sentiment?: string;
  disconnectionReason?: string;
  recordingUrl?: string;

  bookingStatus: BookingStatusName;
  appointmentId?: string;
  /** Short, non-PII reason a booking could not be completed. */
  bookingFailureReason?: string;

  // --- Business-flow state ---------------------------------------------------
  /** The caller asked to speak with a human consultant. */
  consultationRequested: boolean;
  /** The caller asked specifically for their existing consultant/owner. */
  requestedExistingConsultant: boolean;
  /** Delivery state of the captured inquiry to the new-lead API. */
  inquiryStatus: InquiryStatusName;
  /** Urgency of an existing caller's issue. */
  urgency: UrgencyName;
  /** True once the existing caller's personKey was resolved to a lead id. */
  leadResolved: boolean;
  /** True when the identified caller already has an active appointment. */
  hasExistingConsultation: boolean;
  /** The caller's current owner/salesperson, when known. Preserved across the flow. */
  ownerEmail?: string;
  ownerName?: string;

  collectedInfo: CollectedInfo;

  lifecycle: LifecycleEntry[];
  /** Webhook/event identities already applied, for idempotent delivery. */
  processedEventKeys: string[];
  /** When the terminal CRM note was delivered (once). Completion marker. */
  crmUpdatedAt?: string;
  /** When the inbound-call record (API 4) was delivered (once). Completion marker. */
  callRecordSentAt?: string;
  /**
   * Lease claim timestamp for CRM delivery. Set while a delivery is in flight so a
   * concurrent delivery stands down; reclaimable once the lease expires (a crashed
   * holder). Never a completion signal — the two markers above are.
   */
  crmDeliveryClaimedAt?: string;

  /** Sanitized, non-PII error notes for debugging. */
  errors: string[];

  createdAt: string;
  updatedAt: string;
}
