import { logger } from '../lib/logger.js';
import { LifecycleEvent, type CallRecord } from '../domain/call.js';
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
 * means Guided Boost returned a (likely 2xx) body we could not read. For these we keep
 * the attempt on record and free only the lease, so a redelivery is flagged a possible
 * duplicate rather than silently re-sent or silently dropped. A 4xx / 429 / auth /
 * not-found / unsupported error (and an `ok:false` body) means the request was rejected
 * and NOT delivered — safe to forget so a clean retry re-POSTs with no duplicate risk.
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
  outcome: 'sent' | 'failed';
  leadId?: string;
  alertSent?: boolean;
  leadCreated?: boolean;
  /**
   * True when this submission was collapsed onto an in-flight or already-sent
   * submission of the SAME issue in the same call: no second issue was POSTed and no
   * duplicate agent notification was sent. The caller must NOT claim a fresh alert.
   */
  deduplicated?: boolean;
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
  const claim = await repo.claimIssueDelivery(retellCallId, signature, leaseMs, deps.now);
  if (!claim.claimed) {
    // An earlier or concurrent submission of this exact issue already holds the claim
    // or has been sent. Do NOT POST again; report deduplicated without a fresh alert.
    await repo.recordLifecycle(retellCallId, LifecycleEvent.ISSUE_DEDUPLICATED, {
      kind: params.kind,
      urgent,
    });
    return { outcome: 'sent', deduplicated: true };
  }
  if (claim.possibleDuplicate) {
    // We reclaimed a lease from an earlier attempt whose outcome was uncertain. The
    // single-shot endpoint has no dedup key, so re-sending may duplicate the agent
    // email — record that honestly. We still re-send: never silently drop the issue.
    await repo.recordLifecycle(retellCallId, LifecycleEvent.ISSUE_POSSIBLE_DUPLICATE, {
      kind: params.kind,
      urgent,
      reason: 'uncertain_prior_attempt',
    });
  }

  // The persisted call-record brand is the source of truth; an explicit dep wins.
  const input = buildIssueInput(record, params, deps.brand ?? record.brand);

  let result: Awaited<ReturnType<GuidedBoostClient['submitInboundIssue']>>;
  try {
    result = await client.submitInboundIssue(input);
  } catch (error) {
    // Release the claim so the issue is not stuck. On an UNCERTAIN failure keep the
    // attempt on record (free the lease only) so a redelivery is flagged a possible
    // duplicate; on a DEFINITE non-delivery forget it so a clean retry re-POSTs.
    if (isUncertainIssueFailure(error)) {
      await repo.releaseIssueDeliveryLease(retellCallId, signature);
    } else {
      await repo.abandonIssueDelivery(retellCallId, signature);
    }
    logger.error(
      { retellCallId, err: error instanceof Error ? error.name : 'unknown' },
      'issue submit failed; retained locally for retry',
    );
    return recordFailure(repo, retellCallId, params, urgent);
  }

  if (result.ok !== true) {
    // Guided Boost answered but did not create the issue: a definite non-delivery, so
    // forget the attempt and let a clean retry re-POST without duplicate risk.
    await repo.abandonIssueDelivery(retellCallId, signature);
    return recordFailure(repo, retellCallId, params, urgent);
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
      ...(claim.possibleDuplicate ? { possibleDuplicate: true } : {}),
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

/** Preserves the issue locally and marks the CRM operation failed (for retry). */
async function recordFailure(
  repo: CallRepository,
  retellCallId: string,
  params: SubmitIssueParams,
  urgent: boolean,
): Promise<SubmitIssueResult> {
  await repo.recordError(retellCallId, 'issue submit failed');
  await repo.recordLifecycle(retellCallId, LifecycleEvent.EXISTING_LEAD_ISSUE, {
    kind: params.kind,
    urgent,
    delivery: 'local_only',
  });
  await repo.recordLifecycle(retellCallId, LifecycleEvent.CRM_UPDATE_FAILED, {
    reason: 'issue_submit',
  });
  return { outcome: 'failed' };
}
