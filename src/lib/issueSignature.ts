import { createHash } from 'node:crypto';

/**
 * A stable per-issue signature used to deduplicate repeated `log_issue` calls WITHIN
 * one inbound call. Two submissions are "the same issue" when their kind, urgency and
 * (normalized) text match — so a repeated/duplicate tool invocation is collapsed, but
 * a GENUINELY DIFFERENT issue (different wording or classification) is still allowed.
 *
 * Normalization is deliberately light (trim, lowercase, collapse internal whitespace)
 * so trivial re-tries by the agent collapse while meaningfully different text does not.
 * It is NOT a semantic match: paraphrased repeats ("get me a human" vs "I need a
 * person") produce different signatures and are the agent prompt's responsibility.
 *
 * The result is a short hex digest (safe to store and log — it carries no PII; the
 * raw issue text is hashed, never kept in the key).
 */
export function issueSignature(kind: string, urgency: string, issue: string): string {
  const normalized = issue.trim().toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256')
    .update(`${kind}\u0000${urgency}\u0000${normalized}`)
    .digest('hex')
    .slice(0, 40);
}
