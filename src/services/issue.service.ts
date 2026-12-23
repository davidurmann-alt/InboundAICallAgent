import { logger } from '../lib/logger.js';
import { ISSUE_STALE_CLAIM_MS, LifecycleEvent, type CallRecord } from '../domain/call.js';
import { GuidedBoostClient } from '../integrations/guidedBoost/client.js';
import type {
  IssueKind,
  IssueUrgency,
  SubmitInboundIssueInput,
} from '../integrations/guidedBoost/client.js';
import { GuidedBoostError } from '../integrations/guidedBoost/errors.js';
import { issueSignature } from '../lib/issueSignature.js';
import type { CallRepository } from '../repositories/callRepository.js';

/**
 * How long one issue-delivery claim is held before it is reclaimable. An inbound call
 * lasts seconds, so this comfortably dedups a repeated/concurrent `log_issue` for the
 * SAME issue within a single call, while still letting a genuinely stuck claim (a
 * crashed process) be reclaimed afterwards.
 */
export const DEFAULT_ISSUE_LEASE_MS = 60_000;

/**
 * Whether a failed issue POST leaves the outcome UNCERTAIN — i.e. Guided Boost MAY
 * have created the issue and emailed the agent even though we saw an error. Timeouts,
 * transport errors and 5xx responses are uncertain; so is a `contract` error, which
 * means Guided Boost returned a (likely 2xx) body we could not read. For these the
 * attempt is marked `uncertain` and is NEVER re-sent automatically — not by a same-call
 * retry, not by the sweep — because the endpoint has no idempotency key; it is kept for
 * manual review instead of being silently dropped. A 4xx / 429 / auth / not-found /
 * unsupported error (and an `ok:false` body) means the request was rejected and NOT
 * delivered — marked `failed`, so a clean retry may re-POST within the attempt cap.
 */
function isUncertainIssueFailure(error: unknown): boolean {
  if (error instanceof GuidedBoostError) {
    return error.kind === 'server' || error.kind === 'network' || error.kind === 'contract';
  }
  // An unexpected (non-GuidedBoostError) throw: we cannot rule out that the request
  // reached Guided Boost, so treat it as uncertain and never silently drop the issue.
  return true;
}

/**
 * Logs an existing guest's issue to Guided Boost (`POST /api/caller/inbound/issues`,
 * "AN ISSUE ON AN EXISTING GUEST", API 3). Guided Boost writes the issue to the
 * guest's lead, emails the assigned agent (admins too when urgent, or when there is
 * no agent), and creates a lead if the caller had none — so the issue is never lost.
 *
 * This is the SINGLE issue/escalation path (it replaces the old CRM-note escalation
 * service). It never throws: on any failure the issue is preserved locally, a CRM
 * failure is recorded for retry, and the call completes normally.
 */

export interface SubmitIssueParams {
  issue: string;
  kind: IssueKind;
  urgency: IssueUrgency;
}

export interface SubmitIssueResult {
  /**
   * `sent` — Guided Boost accepted it (or it was deduplicated onto a sent / in-flight
   * submission). `failed` — definitely NOT delivered (kept locally; a clean retry is
   * allowed within the attempt cap). `uncertain` — it MAY already have been delivered
   * (an uncertain failure now, or an earlier one); it is never re-sent automatically and
   * is held for manual review. The caller must not claim a fresh alert for `uncertain`.
   */
  outcome: 'sent' | 'failed' | 'uncertain';
  leadId?: string;
  alertSent?: boolean;
  leadCreated?: boolean;
  /**
   * True when this submission was collapsed onto an in-flight or already-sent
   * submission of the SAME issue in the same call: no second issue was POSTed and no
   * duplicate agent notification was sent. The caller must NOT claim a fresh alert.
   */
  deduplicated?: boolean;
  /**
   * True when NO Guided Boost request was made for this submission because an earlier
   * attempt for the same issue is uncertain, or definite rejections hit the attempt cap.
   */
  suppressed?: boolean;
}

export interface SubmitIssueDeps {
  client?: GuidedBoostClient;
  /** Brand override; defaults to the configured GUIDED_BOOST_BRAND. */
  brand?: string;
  /** Issue-delivery lease window; defaults to {@link DEFAULT_ISSUE_LEASE_MS}. */
  leaseMs?: number;
  /** Clock override (ms epoch) for deterministic tests. */
  now?: number;
}

/** Runs a best-effort persistence write that must never fail an already-sent issue. */
async function safePersist(
  retellCallId: string,
  what: string,
  op: () => Promise<unknown>,
): Promise<void> {
  try {
    await op();
  } catch (error) {
    logger.warn(
      { retellCallId, what, err: error instanceof Error ? error.name : 'unknown' },
      'issue delivered but a follow-up persistence write failed',
    );
  }
}

/** Builds the Guided Boost issue request from the call record. Non-empty only. */
export function buildIssueInput(
  record: CallRecord,
  params: SubmitIssueParams,
  brand: string,
): SubmitInboundIssueInput {
  const input: SubmitInboundIssueInput = {
    brand,
    issue: params.issue,
    kind: params.kind,
    urgency: params.urgency,
    phone: record.callerNumber ?? null,
    leadId: record.leadId ?? null,
    callId: record.retellCallId,
  };
  if (record.collectedInfo.email) input.email = record.collectedInfo.email;
  if (record.summary) input.summary = record.summary;
  if (record.transcript) input.transcript = record.transcript;
  return input;
}

export async function submitIssue(
  retellCallId: string,
  repo: CallRepository,
  params: SubmitIssueParams,
  deps: SubmitIssueDeps = {},
): Promise<SubmitIssueResult> {
  const record = await repo.getByRetellCallId(retellCallId);
  if (!record) return { outcome: 'failed' };
  const urgent = params.urgency === 'urgent';

  let client: GuidedBoostClient | null;
  try {
    client = deps.client ?? new GuidedBoostClient();
  } catch {
    client = null;
  }

  if (!client) {
    await repo.recordLifecycle(retellCallId, LifecycleEvent.EXISTING_LEAD_ISSUE, {
      kind: params.kind,
      urgent,
      delivery: 'local_only',
    });
    await repo.recordError(retellCallId, 'issue submit: Guided Boost not configured');
    return { outcome: 'failed' };
  }

  // Atomically claim delivery of THIS issue (keyed by a signature over kind + urgency +
  // normalized text). A repeated or concurrent log_issue for the same issue in the same
  // call does not win the claim and must not POST again; a genuinely different issue has
  // a different signature and claims independently.
  const signature = issueSignature(params.kind, params.urgency, params.issue);
  const leaseMs = deps.leaseMs ?? DEFAULT_ISSUE_LEASE_MS;
  // The payload is persisted on the ledger row so a failed delivery can be rebuilt and
  // re-POSTed after the call ends / the process restarts (durable redelivery, L7).
  const claim = await repo.claimIssueDelivery(
    retellCallId,
    signature,
    leaseMs,
    { issue: params.issue, kind: params.kind, urgency: params.urgency },
    deps.now,
  );
  if (!claim.claimed) {
    if (claim.refusal === 'uncertain') {
      // An earlier attempt for this exact issue MAY already have created it and emailed
      // the agent (uncertain failure, or a crashed/expired in-flight POST). The endpoint
      // has no idempotency key, so a re-send could duplicate it: never re-send. The issue
      // stays on the ledger for manual review.
      await repo.recordLifecycle(retellCallId, LifecycleEvent.ISSUE_RETRY_SUPPRESSED, {
        kind: params.kind,
        urgent,
        reason: 'uncertain_prior_attempt',
      });
      return { outcome: 'uncertain', deduplicated: true, suppressed: true };
    }
    if (claim.refusal === 'exhausted') {
      // Definitely rejected too many times: stop sending; keep it for manual review.
      await repo.recordLifecycle(retellCallId, LifecycleEvent.ISSUE_RETRY_SUPPRESSED, {
        kind: params.kind,
        urgent,
        reason: 'attempts_exhausted',
      });
      return { outcome: 'failed', suppressed: true };
    }
    // An earlier or concurrent submission of this exact issue already holds the claim
    // or has been sent. Do NOT POST again; report deduplicated without a fresh alert.
    await repo.recordLifecycle(retellCallId, LifecycleEvent.ISSUE_DEDUPLICATED, {
      kind: params.kind,
      urgent,
    });
    return { outcome: 'sent', deduplicated: true };
  }

  // The persisted call-record brand is the source of truth; an explicit dep wins.
  const input = buildIssueInput(record, params, deps.brand ?? record.brand);

  let result: Awaited<ReturnType<GuidedBoostClient['submitInboundIssue']>>;
  try {
    result = await client.submitInboundIssue(input);
  } catch (error) {
    // End the claim. An UNCERTAIN failure may have landed: mark it 'uncertain' so it is
    // never re-sent (in-call or by the sweep). A DEFINITE non-delivery is marked
    // 'failed' so a clean retry may re-POST within the attempt cap.
    const uncertain = isUncertainIssueFailure(error);
    if (uncertain) {
      await repo.releaseIssueDeliveryLease(retellCallId, signature);
    } else {
      await repo.abandonIssueDelivery(retellCallId, signature);
    }
    logger.error(
      { retellCallId, err: error instanceof Error ? error.name : 'unknown', uncertain },
      uncertain
        ? 'issue submit outcome uncertain; held for review, never auto-resent'
        : 'issue submit rejected; retained locally for retry',
    );
    await recordFailure(repo, retellCallId, params, urgent);
    return { outcome: uncertain ? 'uncertain' : 'failed' };
  }

  if (result.ok !== true) {
    // Guided Boost answered but did not create the issue: a definite non-delivery, so
    // a clean retry may re-POST without duplicate risk.
    await repo.abandonIssueDelivery(retellCallId, signature);
    await recordFailure(repo, retellCallId, params, urgent);
    return { outcome: 'failed' };
  }

  // Delivered. Mark the dedup terminal FIRST and best-effort, before any other write, so
  // a later same-call submission is deduplicated even if the writes below fail. If the
  // marker write itself fails, the still-held lease gates re-entry for the rest of the
  // call. Every post-success write is best-effort: a persistence failure must never
  // turn a delivered-and-emailed issue into a reported failure (which would re-POST).
  await safePersist(retellCallId, 'mark_issue_sent', () =>
    repo.markIssueDeliverySent(retellCallId, signature, deps.now),
  );

  const patch: Parameters<CallRepository['update']>[1] = {};
  if (result.lead_id && !record.leadId) {
    patch.leadId = result.lead_id;
    patch.leadResolved = true;
    patch.leadCreated = result.lead_created === true;
  }
  if (result.owner?.name && !record.ownerName) patch.ownerName = result.owner.name;
  if (result.owner?.email && !record.ownerEmail) patch.ownerEmail = result.owner.email;
  if (Object.keys(patch).length > 0) {
    await safePersist(retellCallId, 'issue_patch', () => repo.update(retellCallId, patch));
  }

  const alertSent = result.alert_sent === true;
  const leadCreated = result.lead_created === true;
  const adminCopied = Array.isArray(result.alerted?.cc) && result.alerted.cc.length > 0;

  await safePersist(retellCallId, 'issue_lifecycle', () =>
    repo.recordLifecycle(retellCallId, LifecycleEvent.EXISTING_LEAD_ISSUE, {
      kind: params.kind,
      urgent,
      delivery: 'sent',
      alertSent,
      leadCreated,
      ...(result.lead_id ? { leadId: result.lead_id } : {}),
    }),
  );
  if (urgent) {
    await safePersist(retellCallId, 'urgent_lifecycle', () =>
      repo.recordLifecycle(retellCallId, LifecycleEvent.URGENT_ESCALATION, {
        alertSent,
        adminCopied,
        via: 'guided_boost',
      }),
    );
  }

  return {
    outcome: 'sent',
    ...(result.lead_id ? { leadId: result.lead_id } : {}),
    alertSent,
    leadCreated,
    deduplicated: false,
  };
}

// --- Durable redelivery (finding L7) ---------------------------------------------

const ISSUE_KINDS: ReadonlySet<string> = new Set<IssueKind>([
  'question',
  'existing_booking',
  'wants_consultant',
  'complaint',
  'other',
]);
const ISSUE_URGENCIES: ReadonlySet<string> = new Set<IssueUrgency>(['normal', 'urgent']);

export interface IssueRedeliverySweepOptions {
  /** Only re-drive deliveries idle for at least this long (cadence + no live-call race). */
  olderThanMs?: number;
  /** Max deliveries to re-drive per sweep. */
  limit?: number;
  /** A `claimed` row older than this is a crashed attempt → terminal `uncertain`. */
  staleClaimMs?: number;
  /** Clock override (ms epoch) for deterministic tests. */
  now?: number;
}

export interface IssueRedeliverySweepResult {
  /** Crashed in-flight claims moved to the terminal `uncertain` state this run. */
  reaped: number;
  /** Definitely-failed deliveries re-driven this run. */
  attempted: number;
  /** Of those, re-POSTed and accepted by Guided Boost this run. */
  delivered: number;
  /** Deliveries now needing a human (uncertain, exhausted or aged out); -1 if unreadable. */
  needsReview: number;
}

/**
 * Durable recovery for `log_issue` deliveries that failed DURING the call (finding L7).
 *
 * Guided Boost's issue endpoint has NO idempotency key — it is single-shot and emails the
 * agent — so this sweep re-drives ONLY deliveries whose every attempt was a DEFINITE
 * non-delivery (4xx / 429 / auth / `ok:false`): the issue was provably never created, so a
 * re-POST cannot duplicate it. Anything with an UNCERTAIN outcome (timeout / 5xx /
 * unreadable body / a crashed in-flight POST) may already have landed and is NEVER
 * auto-retried; it is held in a terminal review-needed state and counted, so a human can
 * verify in Guided Boost before re-sending.
 *
 * Each re-drive goes through {@link submitIssue}, so it reuses the whole existing safety
 * net unchanged: the atomic claim (a concurrent in-call retry or a second sweep instance
 * stands down instead of double-POSTing), the definite/uncertain failure classification,
 * the sent marker, and the lead/owner adoption. Bounded by `ISSUE_REDELIVERY_MAX_ATTEMPTS`
 * and `ISSUE_REDELIVERY_MAX_AGE_MS` (enforced in the repository query); idle-gated; never
 * throws.
 */
export async function sweepFailedIssues(
  repo: CallRepository,
  deps: { client?: GuidedBoostClient; brand?: string } = {},
  options: IssueRedeliverySweepOptions = {},
): Promise<IssueRedeliverySweepResult> {
  const olderThanMs = options.olderThanMs ?? 60_000;
  const limit = options.limit ?? 50;
  const staleClaimMs = options.staleClaimMs ?? ISSUE_STALE_CLAIM_MS;
  const result: IssueRedeliverySweepResult = {
    reaped: 0,
    attempted: 0,
    delivered: 0,
    needsReview: -1,
  };

  // 1. Crashed in-flight attempts → terminal 'uncertain' (state change only; no POST).
  try {
    result.reaped = await repo.reapStaleIssueClaims(staleClaimMs, options.now);
    if (result.reaped > 0) {
      logger.warn(
        { reaped: result.reaped },
        'issue redelivery: crashed in-flight deliveries marked uncertain (may have landed; needs review)',
      );
    }
  } catch (error) {
    logger.error({ err: errInfo(error) }, 'issue redelivery: stale-claim reap failed');
  }

  // 2. Re-drive DEFINITE failures only.
  try {
    const pending = await repo.findRedeliverableIssues(olderThanMs, limit, options.now);
    for (const item of pending) {
      if (!ISSUE_KINDS.has(item.kind) || !ISSUE_URGENCIES.has(item.urgency)) {
        // Defensive: a persisted value outside the contract is never sent.
        logger.warn(
          { retellCallId: item.retellCallId },
          'issue redelivery: persisted payload has an unknown kind/urgency; skipped',
        );
        continue;
      }
      result.attempted += 1;
      try {
        const sent = await submitIssue(
          item.retellCallId,
          repo,
          {
            issue: item.issue,
            kind: item.kind as IssueKind,
            urgency: item.urgency as IssueUrgency,
          },
          {
            ...(deps.client ? { client: deps.client } : {}),
            ...(deps.brand ? { brand: deps.brand } : {}),
            ...(options.now !== undefined ? { now: options.now } : {}),
          },
        );
        const delivered = sent.outcome === 'sent' && sent.deduplicated !== true;
        if (delivered) result.delivered += 1;
        await safePersist(item.retellCallId, 'issue_redelivery_lifecycle', () =>
          repo.recordLifecycle(item.retellCallId, LifecycleEvent.ISSUE_REDELIVERY_ATTEMPTED, {
            kind: item.kind,
            urgent: item.urgency === 'urgent',
            outcome: delivered
              ? 'sent'
              : sent.outcome === 'uncertain'
                ? 'uncertain'
                : sent.deduplicated === true
                  ? 'deduplicated'
                  : 'failed',
          }),
        );
      } catch (error) {
        logger.error(
          { retellCallId: item.retellCallId, err: error instanceof Error ? error.name : 'unknown' },
          'issue redelivery: item failed',
        );
      }
    }
    if (result.attempted > 0) {
      logger.info(
        { attempted: result.attempted, delivered: result.delivered },
        'issue redelivery sweep complete',
      );
    }
  } catch (error) {
    logger.error({ err: errInfo(error) }, 'issue redelivery: query failed');
  }

  // 3. Observability: how many deliveries need a human (never auto-retried).
  try {
    result.needsReview = await repo.countIssuesNeedingReview(options.now);
    if (result.needsReview > 0) {
      logger.warn(
        { needsReview: result.needsReview },
        'issue deliveries need manual review (uncertain outcome, exhausted or aged out) — verify in Guided Boost before re-sending',
      );
    }
  } catch (error) {
    logger.error({ err: errInfo(error) }, 'issue redelivery: review count failed');
  }

  return result;
}

function errInfo(error: unknown): { name: string; message: string } | 'unknown' {
  return error instanceof Error ? { name: error.name, message: error.message } : 'unknown';
}

/** Preserves the issue locally and records the CRM failure in the call's trace. */
async function recordFailure(
  repo: CallRepository,
  retellCallId: string,
  params: SubmitIssueParams,
  urgent: boolean,
): Promise<void> {
  await repo.recordError(retellCallId, 'issue submit failed');
  await repo.recordLifecycle(retellCallId, LifecycleEvent.EXISTING_LEAD_ISSUE, {
    kind: params.kind,
    urgent,
    delivery: 'local_only',
  });
  await repo.recordLifecycle(retellCallId, LifecycleEvent.CRM_UPDATE_FAILED, {
    reason: 'issue_submit',
  });
}
