-- 0003_crm_delivery — durable, recoverable CRM delivery for call_analyzed.
--
-- The end-of-call CRM push (the lead call note + the inbound-call record) used to
-- run inside the per-event idempotency guard: markEventProcessed was set BEFORE the
-- delivery, so a crash in that window let a webhook retry skip delivery permanently.
--
-- These columns move CRM delivery off the event-dedup guard and onto its own
-- idempotent, concurrency-safe, crash-recoverable mechanism:
--   * call_record_sent_at    — completion marker for the inbound-call record (API 4),
--                              mirroring the existing crm_updated_at note marker, so a
--                              duplicate delivery never re-sends.
--   * crm_delivery_claimed_at — a short lease claim that serializes concurrent
--                              deliveries (the note POST is NOT idempotent), and is
--                              reclaimable after the lease expires if a holder crashed.
--
-- Additive and idempotent (safe to run repeatedly). No data is backfilled: existing
-- rows keep NULL markers; the sweep + webhook path converge them to delivered.

ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS call_record_sent_at     TIMESTAMPTZ;
ALTER TABLE inbound_calls ADD COLUMN IF NOT EXISTS crm_delivery_claimed_at TIMESTAMPTZ;

-- Supports the pending-delivery sweep: find analyzed calls whose CRM delivery is not
-- yet complete. Partial index keeps it tiny (only incomplete deliveries are indexed).
CREATE INDEX IF NOT EXISTS idx_inbound_calls_crm_delivery_pending
  ON inbound_calls (updated_at)
  WHERE status = 'ANALYZED' AND (crm_updated_at IS NULL OR call_record_sent_at IS NULL);
