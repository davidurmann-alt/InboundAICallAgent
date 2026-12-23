import { describe, it, expect, beforeEach, vi } from 'vitest';
import { submitIssue, type SubmitIssueParams } from './issue.service.js';
import {
  createInMemoryCallRepository,
  type CallRepository,
} from '../repositories/callRepository.js';
import { fakeGuidedBoostClient } from '../testing/helpers.js';
import { GuidedBoostError } from '../integrations/guidedBoost/errors.js';
import { LifecycleEvent } from '../domain/call.js';

/**
 * Server-side duplicate-issue protection. These tests pin the delivery semantics of
 * submitIssue: a repeated or concurrent log_issue for the SAME issue in one call must
 * not create a second Guided Boost issue or a second agent email, while a genuinely
 * different issue, and the same issue in a different call, still go through. Uncertain
 * failures (timeouts / 5xx) are redelivered (never silently dropped) and flagged a
 * possible duplicate; a delivered issue survives a later local-persistence failure.
 */

const ISSUE: SubmitIssueParams = {
  issue: 'My invoice total looks wrong, please check it.',
  kind: 'existing_booking',
  urgency: 'normal',
};

const OK_ISSUE_RESPONSE = {
  ok: true,
  lead_id: null,
  lead_created: false,
  owner: null,
  alerted: { to: [], cc: [] },
  alert_sent: true,
};

/** A fake client whose submitInboundIssue is a standalone spy (held separately so
 *  assertions on it do not trip the unbound-method lint rule). */
function clientWithIssueSpy(
  impl: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue(OK_ISSUE_RESPONSE),
): { client: ReturnType<typeof fakeGuidedBoostClient>; submit: ReturnType<typeof vi.fn> } {
  const submit = impl;
  return { client: fakeGuidedBoostClient({ submitInboundIssue: submit }), submit };
}

async function seed(repo: CallRepository, retellCallId: string): Promise<void> {
  await repo.createOrGetInbound({ retellCallId, callerNumber: '+15551230001' });
}

function lifecycleEvents(repo: CallRepository, retellCallId: string): Promise<string[]> {
  return repo.getByRetellCallId(retellCallId).then((r) => (r?.lifecycle ?? []).map((e) => e.event));
}

describe('submitIssue — server-side duplicate protection', () => {
  let repo: CallRepository;

  beforeEach(async () => {
    repo = createInMemoryCallRepository();
    await seed(repo, 'call_dedup');
  });

  it('two identical sequential submissions POST once and dedup the second', async () => {
    const { client, submit } = clientWithIssueSpy();

    const first = await submitIssue('call_dedup', repo, ISSUE, { client });
    const second = await submitIssue('call_dedup', repo, ISSUE, { client });

    expect(first.outcome).toBe('sent');
    expect(first.deduplicated).toBe(false);
    expect(second.outcome).toBe('sent');
    expect(second.deduplicated).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(await lifecycleEvents(repo, 'call_dedup')).toContain(LifecycleEvent.ISSUE_DEDUPLICATED);
  });

  it('two concurrent submissions of the same issue POST exactly once', async () => {
    const { client, submit } = clientWithIssueSpy();

    const [a, b] = await Promise.all([
      submitIssue('call_dedup', repo, ISSUE, { client }),
      submitIssue('call_dedup', repo, ISSUE, { client }),
    ]);

    const outcomes = [a, b];
    expect(outcomes.filter((r) => r.deduplicated === false)).toHaveLength(1);
    expect(outcomes.filter((r) => r.deduplicated === true)).toHaveLength(1);
    expect(outcomes.every((r) => r.outcome === 'sent')).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('never re-sends after an API timeout (uncertain): the retry is suppressed, not re-POSTed', async () => {
    // L7-A (changed by owner decision): the first POST timed out, so it MAY already have
    // created the issue and emailed the agent. The endpoint has no idempotency key, so a
    // same-call retry must NOT re-POST. The issue is kept for manual review, not dropped.
    const { client: timeoutClient, submit: timeoutSubmit } = clientWithIssueSpy(
      vi.fn().mockRejectedValue(new GuidedBoostError('network', 'request timed out')),
    );
    const first = await submitIssue('call_dedup', repo, ISSUE, { client: timeoutClient });
    expect(first.outcome).toBe('uncertain');
    expect(timeoutSubmit).toHaveBeenCalledTimes(1);

    const { client: okClient, submit: okSubmit } = clientWithIssueSpy();
    const second = await submitIssue('call_dedup', repo, ISSUE, { client: okClient });

    expect(second).toMatchObject({ outcome: 'uncertain', suppressed: true });
    expect(okSubmit).not.toHaveBeenCalled(); // no second Guided Boost request
    const events = await lifecycleEvents(repo, 'call_dedup');
    expect(events).toContain(LifecycleEvent.ISSUE_RETRY_SUPPRESSED);
    expect(events).not.toContain(LifecycleEvent.ISSUE_POSSIBLE_DUPLICATE);
  });

  it('a definite (4xx) failure allows a clean retry with no possible-duplicate flag', async () => {
    const { client: rejectClient } = clientWithIssueSpy(
      vi.fn().mockRejectedValue(new GuidedBoostError('client', 'bad request', { status: 400 })),
    );
    const first = await submitIssue('call_dedup', repo, ISSUE, { client: rejectClient });
    expect(first.outcome).toBe('failed');

    const { client: okClient, submit: okSubmit } = clientWithIssueSpy();
    const second = await submitIssue('call_dedup', repo, ISSUE, { client: okClient });

    expect(second.outcome).toBe('sent');
    expect(second.deduplicated).toBe(false);
    expect(okSubmit).toHaveBeenCalledTimes(1);
    // A rejected request was never delivered, so no possible-duplicate is recorded.
    expect(await lifecycleEvents(repo, 'call_dedup')).not.toContain(
      LifecycleEvent.ISSUE_POSSIBLE_DUPLICATE,
    );
  });

  it('keeps a delivered issue sent when a later local persistence write fails', async () => {
    // The POST succeeds, but persisting the sent-marker throws. The issue must still be
    // reported sent (not a false failure), and a retry must dedup rather than re-POST —
    // the held lease backstops the failed marker write.
    const { client, submit } = clientWithIssueSpy();
    const markSpy = vi
      .spyOn(repo, 'markIssueDeliverySent')
      .mockRejectedValue(new Error('db write failed'));

    const first = await submitIssue('call_dedup', repo, ISSUE, { client });
    expect(first.outcome).toBe('sent');
    expect(markSpy).toHaveBeenCalledTimes(1);

    const second = await submitIssue('call_dedup', repo, ISSUE, { client });
    expect(second.deduplicated).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1); // not re-POSTed
  });

  it('allows a genuinely different issue in the same call', async () => {
    const { client, submit } = clientWithIssueSpy();

    const first = await submitIssue('call_dedup', repo, ISSUE, { client });
    const second = await submitIssue(
      'call_dedup',
      repo,
      { issue: 'Also, can you change my pickup time?', kind: 'question', urgency: 'normal' },
      { client },
    );

    expect(first.outcome).toBe('sent');
    expect(first.deduplicated).toBe(false);
    expect(second.outcome).toBe('sent');
    expect(second.deduplicated).toBe(false);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('does not dedup the same issue across different calls from the same guest', async () => {
    await seed(repo, 'call_a');
    await seed(repo, 'call_b');
    const { client, submit } = clientWithIssueSpy();

    const a = await submitIssue('call_a', repo, ISSUE, { client });
    const b = await submitIssue('call_b', repo, ISSUE, { client });

    expect(a.outcome).toBe('sent');
    expect(a.deduplicated).toBe(false);
    expect(b.outcome).toBe('sent');
    expect(b.deduplicated).toBe(false);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('sends an urgent existing-booking issue and records an escalation', async () => {
    const { client } = clientWithIssueSpy();

    const result = await submitIssue(
      'call_dedup',
      repo,
      {
        issue: 'My trip starts tomorrow and I have no confirmation.',
        kind: 'existing_booking',
        urgency: 'urgent',
      },
      { client },
    );

    expect(result.outcome).toBe('sent');
    expect(result.alertSent).toBe(true);
    const events = await lifecycleEvents(repo, 'call_dedup');
    expect(events).toContain(LifecycleEvent.EXISTING_LEAD_ISSUE);
    expect(events).toContain(LifecycleEvent.URGENT_ESCALATION);
  });

  it('allows a follow-up urgent request after an existing-booking issue', async () => {
    const { client, submit } = clientWithIssueSpy();

    const booking = await submitIssue(
      'call_dedup',
      repo,
      {
        issue: 'Question about my existing booking reference.',
        kind: 'existing_booking',
        urgency: 'normal',
      },
      { client },
    );
    const urgent = await submitIssue(
      'call_dedup',
      repo,
      {
        issue: 'Actually I need to speak to a consultant right now.',
        kind: 'wants_consultant',
        urgency: 'urgent',
      },
      { client },
    );

    expect(booking.outcome).toBe('sent');
    expect(booking.deduplicated).toBe(false);
    expect(urgent.outcome).toBe('sent');
    expect(urgent.deduplicated).toBe(false);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(await lifecycleEvents(repo, 'call_dedup')).toContain(LifecycleEvent.URGENT_ESCALATION);
  });
});
