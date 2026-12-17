# Inbound AI Call Agent — Reliability Audit (2026-12-17)

Independent audit of the InboundAICallAgent service (separate repo; no runtime
dependency on CallScheduler). Baseline before this audit was healthy:
`tsc --noEmit` clean, `eslint .` clean, **130 tests passing**. The two fixes below
keep all three green (still 130 tests). No live Retell/CRM calls were made, no
secrets touched, no database migration added.

## Scope audited

Webhook lifecycle (`inboundWebhook.service.ts`), caller identification
(`callerIdentification.service.ts`), the in-call tool surface
(`inboundTools.service.ts`), booking (`booking.service.ts`), the Guided Boost
client + transport (`integrations/guidedBoost/client.ts`), CRM finalize
(`crmUpdate.service.ts`), call-record send (`callRecord.service.ts`), outcome
mapping (`integrations/retell/outcomeMap.ts`), and config (`config/env.ts`).

## Findings

### 1. [FIXED] Answer-time dead air: caller identification used the retried client

`identifyCaller` built the **default** Guided Boost client, which retries on
transient failures: `GUIDED_BOOST_MAX_RETRIES=3` × `GUIDED_BOOST_TIMEOUT_MS=10000`
plus backoff ≈ **up to ~40 seconds**. It runs in two interactive places:

- the synchronous `call_inbound` answer-time hook (the caller is in silence before
  the agent even speaks, and Retell's inbound hook has its own short deadline), and
- the in-call `identify_caller` tool.

A slow or flaky Guided Boost could therefore stack tens of seconds of dead air onto
the start of a call (or blow the Retell hook deadline). `booking.service.ts` already
solves this exact problem for slot lookups with a short-timeout, no-retry
"interactive" client; identification simply didn't use the same pattern.

**Fix:** `identifyCaller` now uses an interactive client (`timeoutMs: 8000`,
`maxRetries: 0`), so a slow upstream degrades to "unknown caller" in one bounded
attempt. Mirrors `booking.service.ts`'s `interactiveClient`; the single-shot
behavior is covered by the Guided Boost client tests (`maxRetries: 0`).

### 2. [FIXED] Mid-call hang: the in-call tool client used the retried client

`inboundTools.service.ts`'s `gbClient()` helper (used by `get_lead`, and the
write tools) also built the default retried client. `get_lead` is a retried GET, so
a slow Guided Boost could hang ~40s **during** a live call. (The write tools are
single-shot regardless, and lead create/update are gated off — see finding 4 — so
`get_lead` was the live exposure.)

**Fix:** `gbClient()` now builds an interactive client (`timeoutMs: 8000`,
`maxRetries: 0`). Every tool runs while the caller is on the line, so the whole
in-call Guided Boost surface is now consistently bounded. `get_slots`/`book`
already used `booking.service`'s interactive client and are unaffected.

### 3. [REPORTED — known/deferred] CRM delivery can be lost if the process crashes mid-`call_analyzed`

In `handleLifecycleEvent`, `markEventProcessed(callId, event)` is set **before**
the `call_analyzed` side effects run. If the process crashes after the mark but
before `finalizeCrmUpdate` / `sendCallRecord` complete, the Retell webhook retry
finds the event already marked, skips the whole block, and the CRM call note +
inbound-call row are never delivered. The durable Neon record is retained, so no
call data is lost locally — only the CRM push is dropped, with no sweep to recover
it.

This is **already documented by the team** as a deferred follow-up:
`crmUpdate.service.ts` says *"A durable CRM-note retry queue is a documented
follow-up."* So it is a known, accepted limitation with Neon as the backstop, not
an unknown bug — left as-is here rather than refactored unilaterally.

**Recommended fix (pick one):**
- Run the two deliveries **outside** the per-event dedup gate for `call_analyzed`.
  `finalizeCrmUpdate` already self-guards on `crmUpdatedAt` (fires once,
  crash-recoverable); `sendCallRecord` is a call-id-keyed upsert the client already
  documents as a safe duplicate. This makes delivery at-least-once + idempotent at
  the cost of an occasional duplicate `POST /inbound/calls` on a normal redelivery.
- Or add the planned durable retry sweep over Neon records with no `crmUpdatedAt`.

### 4. [OBSERVATION] Guided Boost contract dependencies to re-verify with David

The inbound code calls several Guided Boost routes as authoritative:
`/api/caller/inbound/{identify,inquiries,issues,calls}` and `/api/crm/search`
(phone lookup). `PROJECT_CONTEXT.md` (an early-inspection doc) listed caller
identification and inbound result reporting as **open questions**; the later git
history ("Guided Boost integration", issue-submission API) indicates they were
since confirmed, but this audit could not re-verify them against the Guided Boost
source. The code is appropriately defensive where contracts are soft:
`/api/crm/search` uses a guessed `q` param with a strict phone-match check (an
unexpected shape only ever yields "unknown caller"), and lead create/update are
gated behind `LEAD_WRITE_ENDPOINTS_CONFIRMED=false` (they raise `unsupported`
without firing a request, and the tools capture details locally instead). Action:
confirm these four `/api/caller/inbound/*` shapes and the `search` param with
David, then flip `LEAD_WRITE_ENDPOINTS_CONFIRMED` only with the real path/schema.

### 5. [OBSERVATION] PROJECT_CONTEXT.md is stale

It still describes implemented services (webhook lifecycle, Guided Boost client,
caller identification) as "placeholder" / "to build later." Harmless but
misleading; worth a refresh so it reflects the shipped implementation.

## What is solid (not changed)

Strong patterns worth noting: signature verification fails closed; webhook
processing is idempotent and forward-only (keyed on the provider call id);
secondary CRM effects never fail the webhook; in-call tools bind the lead
**server-side** from `call_id` (never trust a lead id in model args);
booking/payment details are gated behind `verified_by_phone`; bookings are reported
successful only on `booked === true`; a duplicate consultation is refused
server-side; logging masks phone numbers and carries no PII. The inbound outcome
map is conservative (defaults to UNKNOWN; business outcomes set from what tools
recorded, not guessed).
