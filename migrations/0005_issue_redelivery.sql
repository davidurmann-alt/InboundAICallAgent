-- 0005_issue_redelivery — durable payload + richer terminal states for log_issue
-- redelivery (finding L7).
--
-- The issue ledger (0004) deduplicated repeated/concurrent `log_issue` calls WITHIN a
-- call, but a `log_issue` that FAILED to reach Guided Boost was never re-driven after
-- the call ended: the definite-failure path DELETED the row and the issue text/kind/
-- urgency were never persisted, so nothing could reconstruct and re-POST the escalation.
--
-- Guided Boost's issue endpoint (`POST /api/caller/inbound/issues`) has NO idempotency
-- key — it is single-shot and emails the assigned agent, so a blind re-POST can create a
-- DUPLICATE issue and a DUPLICATE email. Durable redelivery is therefore safe ONLY for a
-- DEFINITE non-delivery (4xx / 429 / auth / `ok:false` — provably never created). An
-- UNCERTAIN outcome (timeout / 5xx / unreadable body) may already have landed and is
-- NEVER auto-retried.
--
-- This migration keeps the ledger as the single source of truth and makes it durable:
--   * issue / kind / urgency — the payload needed to rebuild the issue POST after the
--     call ends or the process restarts. (The signature in the PK is a hash and cannot
--     be reversed, so the raw fields are stored here; the issue text is already persisted
--     on the call record's transcript/summary, so this adds no new class of stored data.)
--   * updated_at — last state change; the redelivery sweep's idle gate and ordering key.
--   * uncertain  — STICKY: true once ANY attempt for this signature had an unknown
--                  outcome (an uncertain failure, or a crashed in-flight attempt). Such an
--                  attempt MAY have created the issue + emailed, so a later re-POST could
--                  duplicate it. Never cleared except by a successful send.
--
-- Status now has four meanings (TEXT, no enum constraint, so no type change):
--   * 'claimed'   — an attempt is in flight / its lease is held (unchanged).
--   * 'sent'      — Guided Boost accepted the issue (terminal; never re-POSTed) (unchanged).
--   * 'failed'    — the LAST attempt was a DEFINITE non-delivery. If `uncertain` is false,
--                   no attempt ever landed, so a retry — a same-call `log_issue` or the
--                   durable redelivery sweep — may re-POST it, bounded by the attempt cap
--                   (and, for the sweep, created_at age). Replaces the old DELETE-on-abandon
--                   so the payload survives for redelivery.
--   * 'uncertain' — an attempt's outcome is UNKNOWN (uncertain failure, or an expired /
--                   crashed in-flight claim). NEVER re-POSTed by anyone; manual review.
--
-- Claim rule (PostgresCallRepository.claimIssueDelivery): a conflicting row is reclaimed
-- ONLY when status = 'failed' AND uncertain = false AND attempts < cap, inside the single
-- atomic upsert. An expired 'claimed' row is never reclaimed; it is moved to 'uncertain'.
--
-- Additive and idempotent (safe to run repeatedly). Backfill only `updated_at` for
-- existing rows; pre-existing rows have NULL issue/kind/urgency and are deliberately NOT
-- redeliverable and NOT counted for review (the sweep skips rows with a NULL payload).

ALTER TABLE inbound_issue_deliveries ADD COLUMN IF NOT EXISTS issue      TEXT;
ALTER TABLE inbound_issue_deliveries ADD COLUMN IF NOT EXISTS kind       TEXT;
ALTER TABLE inbound_issue_deliveries ADD COLUMN IF NOT EXISTS urgency    TEXT;
ALTER TABLE inbound_issue_deliveries ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
ALTER TABLE inbound_issue_deliveries ADD COLUMN IF NOT EXISTS uncertain  BOOLEAN NOT NULL DEFAULT false;

UPDATE inbound_issue_deliveries
   SET updated_at = COALESCE(sent_at, claimed_at, created_at)
 WHERE updated_at IS NULL;

-- Partition the redelivery sweep's working set from the rest of the table cheaply.
CREATE INDEX IF NOT EXISTS inbound_issue_deliveries_redelivery_idx
    ON inbound_issue_deliveries (status, updated_at)
 WHERE status = 'failed';
