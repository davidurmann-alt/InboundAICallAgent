-- 0004_inbound_issue_deliveries — per-call, per-issue dedup for log_issue.
--
-- The existing-guest issue POST (Guided Boost "AN ISSUE ON AN EXISTING GUEST", API 3)
-- is single-shot and NOT idempotent: it writes the issue to the lead and EMAILS the
-- assigned agent. The Retell agent can invoke `log_issue` more than once in a single
-- call (a repeated/duplicated tool call, or two near-simultaneous invocations), which
-- without protection would create duplicate CRM issues and duplicate agent emails.
--
-- This table is a durable ledger of issue deliveries, keyed by (retell_call_id,
-- signature) where the signature is a hash of (kind | urgency | normalized issue
-- text). A repeated submission of the SAME issue collapses onto the same row and is
-- deduplicated; a genuinely DIFFERENT issue has a different signature and is delivered
-- independently. The claim is an atomic insert-or-reclaim CAS (see
-- PostgresCallRepository.claimIssueDelivery), so concurrent claims yield one winner —
-- the other stands down instead of POSTing.
--
--   * status      — 'claimed' while an attempt is in flight / its lease held; 'sent'
--                   once Guided Boost accepted the issue (terminal; never re-POSTed).
--   * claimed_at  — the current lease instant. A clean release (definite non-delivery
--                   path abandons the row; uncertain path NULLs this) or an expired
--                   lease makes the row reclaimable, so a crashed attempt is not stuck.
--   * attempts    — number of claims; >= 2 means a prior attempt existed, which the
--                   caller records as a POSSIBLE DUPLICATE (the single-shot endpoint
--                   has no dedup key, so an uncertain earlier attempt may have landed).
--   * sent_at     — when the terminal 'sent' was recorded.
--
-- Delivery semantics: at-most-once under concurrency and for a repeated same-call
-- submission; at-least-once across an uncertain failure (timeout / 5xx), because a
-- genuine existing-guest escalation is never silently dropped on the chance a prior
-- attempt MIGHT have succeeded — a possible duplicate is preferred and flagged.
--
-- Additive and idempotent (safe to run repeatedly). No backfill.

CREATE TABLE IF NOT EXISTS inbound_issue_deliveries (
  retell_call_id TEXT        NOT NULL,
  signature      TEXT        NOT NULL,
  status         TEXT        NOT NULL DEFAULT 'claimed',
  claimed_at     TIMESTAMPTZ,
  sent_at        TIMESTAMPTZ,
  attempts       INTEGER     NOT NULL DEFAULT 1,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (retell_call_id, signature)
);
