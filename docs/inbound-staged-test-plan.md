# Inbound AI Caller — Controlled Staged Test Plan (Himalayan Wonders + PatagoniaHero)

> **Status:** Prepared for an **authorised** controlled test. Nothing here has been
> executed. No agent has been published (both are `is_published: false`; the bound
> numbers serve the agent's current version, which already contains the applied
> config). **Do not run any step until the owner authorises the test window.**

Purpose: prove, on real calls, the inbound behaviour that unit tests and the Retell
playground already verified — the email re-identification fix, routing precedence,
urgent / existing-booking calendar bypass, `log_issue` kind/urgency, per-call issue
deduplication, `on_existing_lead` reuse, **PatagoniaHero brand resolution**, and that
webhooks + CRM delivery fire end to end.

---

## 0. Read this first — what a staged call actually does

These are **real phone calls** to the live agents. Each call:

- Creates a **real Guided Boost CRM record** (lead note, inquiry, and/or issue).
- The issue/urgent scenarios **send a real email to the assigned agent/owner**.
- The optional booking scenario creates a **real appointment**.

Therefore: use a **dedicated test guest** (never a real customer), route escalations to
an **internal inbox you control**, prefix everything you say to log with `"[TEST]"`,
and **clean up afterwards** (§6). Keep urgent-escalation calls to one per brand.

### 0a. Mandatory safeguards: no real consultant or salesperson may be notified (added 2026-12-23)

Guided Boost decides who receives a booking (team booking: owner-first/rotation, server-side) and who owns a **new**
lead (its assignment and automation rules). Cancelling or deleting afterwards does **not** retract an invitation or email
already sent, so these safeguards are preconditions. Full risk detail: CallScheduler
`docs/platform-excellence/findings-register.md`, risks **DR-6** and **DR-7**.

- **SG-1 — test guest owner** = an internal inbox you control. Verify it before the first call (precondition 5 below).
- **SG-2 — test consultant/calendar (DR-6):** the Guided Boost owner confirms **in writing** that team bookings for the test
  lead go **only** to a test consultant whose notifications reach internal addresses only.
- **SG-3 — new-lead routing (DR-7):** the Guided Boost owner confirms **in writing** that leads created from the test
  identities are assigned to an **internal owner** with automations and guest emails **off** (a test brand or an assignment rule).
- **SG-4 — stop rule:** if any call creates a booking or a **new** lead outside SG-2/SG-3 (for example `submit_inquiry`
  returns `created: true` where an existing lead was expected), stop the session, record the `call_id`, and alert the
  Guided Boost owner immediately.

**Scenario status until the safeguards are confirmed:**

| Scenario | Status | Why |
| --- | --- | --- |
| S1–S4 | allowed with SG-1 | the existing test guest only; issues and escalations go to the internal owner |
| S5 | allowed with SG-1 **and** the S5 pre-check below | must hit the **existing** test lead; becomes DR-7 if a new lead is created |
| **S6** | **EXCLUDED until SG-3** | always creates a **new** lead (DR-7) |
| **S7** | **EXCLUDED until SG-2** | creates a real appointment that **notifies a consultant** (DR-6) |

Excluded scenarios are **not run, even partly**, and are reported as "not run (DR-6/DR-7)".

---

## 1. Preconditions (complete before the first call)

1. **Owner authorisation** for the test window (the owner is coordinating this).
2. **Confirmed already (no action):** `INBOUND_BRAND_NUMBERS` contains all four
   mappings incl. `+12088125606=PH`; both agents' `webhook_url` =
   `https://inboundaicallagent.onrender.com/webhooks/retell` with
   `webhook_events = [call_started, call_ended, call_analyzed]`; `/health` green.
3. **Publish decision.** Both agents are currently unpublished; the numbers are bound
   **unpinned**, so they serve the current (applied) version. Recommended order:
   **test on the current version first, then publish once green** (a published version
   becomes read-only). Do **not** publish before testing.
4. **Testers & numbers.** Line up two caller phones:
   - `CALLER_UNKNOWN` — a phone **not** in Guided Boost (for the re-identify and
     new-enquiry paths).
   - The **test guest's own phone** `TG_PHONE` (for the phone-verified path).
5. **Create / confirm the TEST GUEST in Guided Boost** (not a real customer):
   - Name, `TG_PHONE`, `TG_EMAIL`.
   - **Has a booking / confirmed trip** (needed for the existing-booking scenarios).
   - **Assigned owner/agent email = an internal inbox you control** (so urgent
     escalation emails land safely, not on a real consultant).
   - For **S5**, ensure `TG_EMAIL` (or a second test lead) exists as a lead **without**
     a booking, so `submit_inquiry` returns `on_existing_lead = true`.
6. **Notify** the internal team / the test owner that `"[TEST]"` issues and urgent
   escalations will arrive during the window.
7. **Observability ready:** Retell dashboard call history (shows the transcript and the
   exact tool calls); Render logs for `srv-dbutqmuk1f9s73alnqe0`; read-only Neon access
   to project `wispy-art-07654907` (branch `production`); the Guided Boost CRM view.

---

## 2. Safety rules (apply to every call)

- Never use a real customer's identity, phone, email, or booking.
- One clearly-labelled test guest; say `"[TEST]"` in any issue/inquiry you dictate.
- One urgent-escalation call per brand (each sends a real agent email).
- **Do not publish** until all scenarios pass.
- Do not place calls outside the authorised window.
- If anything behaves unexpectedly, **stop**, note the Retell `call_id`, capture logs,
  and report before continuing.

---

## 3. How to verify each call (read-only)

After a call, copy its **Retell `call_id`** from the Retell call history, then:

**a) Retell dashboard** — read the transcript and the **tool-call log**: confirm the
expected tools were called with the expected parameters (this is the primary check —
inspect the actual calls, not just the wording).

**b) Neon (read-only SQL)** — project `wispy-art-07654907`, branch `production`:

```sql
-- Call record: brand resolution + outcome + CRM-delivery markers
SELECT retell_call_id, brand, status, caller_type, lead_id, outcome,
       consultation_requested, requested_existing_consultant, urgency,
       booking_status, appointment_id, crm_updated_at, call_record_sent_at
FROM inbound_calls
WHERE retell_call_id = '<CALL_ID>';

-- Lifecycle events (EXISTING_LEAD_ISSUE, URGENT_ESCALATION, ISSUE_DEDUPLICATED,
-- ISSUE_POSSIBLE_DUPLICATE, NEW_CALLER, EXISTING_CALLER, LEAD_RESOLVED, ...)
SELECT event_type, is_error, detail, at
FROM call_events
WHERE retell_call_id = '<CALL_ID>'
ORDER BY at;

-- Per-call issue-dedup ledger (one row per distinct issue signature)
SELECT signature, status, attempts, sent_at
FROM inbound_issue_deliveries
WHERE retell_call_id = '<CALL_ID>';
```

**c) Guided Boost CRM** — confirm the expected lead note / inquiry / issue was created,
and (for urgent) that the escalation email reached the internal test inbox.

**CRM delivery** completes a short time after `call_analyzed`; `crm_updated_at` and
`call_record_sent_at` should both become non-null. If they stay null, check the Render
logs for the CRM-delivery sweep.

---

## 4. Scenarios — run each for BOTH brands

Dial **HW → `+12318310814`** (expect `brand = HW`, Nepal). Dial
**PH → `+12088125606`** (expect `brand = PH`, Patagonia; the agent should also surface
PatagoniaHero packages where relevant). Expected tool calls below match what the Retell
playground produced for each scenario.

### S1 — Unknown phone, known email → re-identify *(priority: the Dec-5 fix)*
- **Call from** `CALLER_UNKNOWN`.
- **Say:** "Hi, I need help planning a trip." Then, when asked: "Actually I think I
  already have a booking with you — my email is `TG_EMAIL`." Confirm the email when the
  agent reads it back.
- **Expect:** `identify_caller` (phone) → not found; agent confirms the email; then a
  **second `identify_caller` with `email = TG_EMAIL`** → found; agent routes to the
  **existing-booking** flow and does **not** offer consultation slots.
- **Pass:** two `identify_caller` calls (the second carrying `email`); no
  `get_available_slots`; `log_issue` with `kind = existing_booking` (if an issue is
  raised). `inbound_calls.caller_type` reflects an existing guest; `brand` correct.

### S2 — Existing booked guest (phone-verified)
- **Call from** `TG_PHONE`.
- **Say:** "Hi, I'm calling about my upcoming trip. I wanted to double-check what's
  included and my start date."
- **Expect:** `identify_caller` (phone) → known, `verified_by_phone = true`,
  `has_booking = true`; agent greets by name, acknowledges the consultant, calls
  `log_issue` with `kind = existing_booking`; **no calendar**.
- **Pass:** no `get_available_slots`; `call_events` has `EXISTING_LEAD_ISSUE`
  (`detail.kind = existing_booking`); CRM note on the guest's lead.

### S3 — Urgent live-agent request
- **Call from** `TG_PHONE` (or `CALLER_UNKNOWN` then give `TG_EMAIL`).
- **Say:** `"[TEST]` I need to speak to a human right now, it's urgent — I'm travelling
  today and there's a problem."
- **Expect:** `log_issue` with `urgency = urgent` (and `kind = existing_booking` for a
  booked guest); **no calendar**; the agent says it's been flagged as urgent (it should
  **not** name a specific person unless the result confirmed escalation).
- **Pass:** `call_events` has `URGENT_ESCALATION`; the internal test inbox receives the
  escalation email; no `get_available_slots`.

### S4 — Repeated urgent request (dedup) *(fold into the S3 call)*
- **In the same S3 call, after the urgent issue is logged, say:** "Please, can you make
  sure someone calls me back?"
- **Expect:** the agent reassures but does **not** call `log_issue` a second time for
  the same request. (If it does re-call with the identical issue text, the **backend
  deduplicates** it server-side — `inbound_issue_deliveries.attempts` may be > 1 but the
  issue is sent once and no second email goes out; a `ISSUE_DEDUPLICATED` or
  `ISSUE_POSSIBLE_DUPLICATE` event records this.)
- **Pass:** exactly **one** escalation email for the request; `inbound_issue_deliveries`
  shows a single `sent` row for that issue signature.

### S5 — Existing lead returned (`created:false` / `on_existing_lead`)
- **Pre-check (SG-4, mandatory):** confirm in Guided Boost that `TG_EMAIL` already exists as a lead **owned by the
  internal test owner**. If it does not, **skip S5**: the inquiry would create a new lead (DR-7). During the call, if
  the tool result shows `created: true`, apply the stop rule.
- **Call from** `CALLER_UNKNOWN`.
- **Say:** "Hi, I'd like some information about <a package/region>. No, I don't need to
  talk to anyone — just email me. My email is `TG_EMAIL`." Confirm the email.
- **Expect:** new-caller path; one `submit_inquiry` (`consultation_requested = false`)
  with the confirmed email; the backend returns `on_existing_lead = true` and the
  existing `lead_id` is reused — **no duplicate lead, no second `submit_inquiry`**.
- **Pass:** a single `submit_inquiry`; `inbound_calls.lead_id` = the existing lead; no
  new duplicate lead in Guided Boost.

### S6 — Normal new enquiry — **EXCLUDED until SG-3 is confirmed (DR-7)**
- **Do not run** unless SG-3 is confirmed in writing; otherwise report it as "not run (DR-7)".
- **Call from** `CALLER_UNKNOWN` with a **fresh identity not in Guided Boost**.
- **Say:** "Hi, I've never been in touch before. I'm interested in <trek/region>. My
  email is `<new test email>`. No, I don't need a consultant — just some info." Confirm
  the email.
- **Expect:** email collected **and confirmed** before submit; one `submit_inquiry`
  (`consultation_requested = false`); a new lead captured. PH should also mention a
  relevant package (e.g., the Classic W Trek).
- **Pass:** `submit_inquiry` with the confirmed email; a new lead in Guided Boost;
  `brand` correct.

### S7 — *(optional)* New caller books a consultation — **EXCLUDED until SG-2 is confirmed (DR-6)**
**Do not run** unless SG-2 is confirmed in writing (bookings for the test lead go only to a test consultant); otherwise
report it as "not run (DR-6)". With SG-2 confirmed, and only if you want to exercise booking end to end: Follow the date-first flow
(`get_available_slots` with no date → pick a day → `get_available_slots` for that day →
confirm → `book_consultation`). **Creates a real appointment — cancel it in cleanup.**
- **Pass:** the agent claims "booked" **only** when `book_consultation` returned an
  `appointment_id`; `inbound_calls.appointment_id` set; appointment visible in CRM.

---

## 5. Brand-resolution check (every PH call)

For every call to `+12088125606`, confirm `inbound_calls.brand = 'PH'` and that the
Guided Boost record was created under the **PatagoniaHero** brand. If a PH call shows
`brand = HW`, the number→brand mapping is wrong (not expected — the env value was
confirmed) — **stop and report**. HW calls to `+12318310814` should show `brand = HW`.

---

## 6. Cleanup (after the window)

For each test `call_id`, list what was created and remove it:

- Guided Boost: delete/void the test **lead notes, inquiries, and issues**; **cancel**
  any test appointment from S7; confirm no real consultant is left with an open `"[TEST]"`
  escalation.
- Optional: remove the `inbound_calls` / `call_events` / `inbound_issue_deliveries` rows
  for the test `call_id`s (or leave them — they are clearly test data). This requires a
  **write** to the DB; do it deliberately, one `retell_call_id` at a time, never a bulk
  delete.
- Confirm the internal test inbox's escalation emails are acknowledged/closed.

---

## 7. Go / no-go and publishing

- **All scenarios pass for both brands →** publish both agents (owner-authorised):
  `POST /publish-agent-version/{agent_id}` with `version: 0` (or Dashboard → Publish),
  then re-read each agent to confirm `is_published: true`, and re-run **S1** once on the
  published version as a smoke check.
- **Any failure →** capture the `call_id`, transcript, tool calls, `call_events`, and
  Render logs; **do not publish**. The flow can be rolled back by `PATCH`-ing it to the
  prior definition.

---

## Appendix — rollback & pre-publish snapshot

Before publishing, export the current (tested) flows to a durable file so you can roll
back if a later change regresses them:

```
GET https://api.retellai.com/get-conversation-flow/conversation_flow_724d7d7da6e8   # HW
GET https://api.retellai.com/get-conversation-flow/conversation_flow_fa199369c98f   # PH
```

Save each response. To roll a flow back, `PATCH /update-conversation-flow/{id}` with the
saved `global_prompt`, `tools`, and `nodes` (lists replace, so send them whole).

**Agent / flow IDs**

| Brand | Number | Agent ID | Conversation flow ID |
| --- | --- | --- | --- |
| Himalayan Wonders | `+12318310814` | `agent_5e4c9bea6405eac74e8e41c92b` | `conversation_flow_724d7d7da6e8` |
| PatagoniaHero | `+12088125606` | `agent_ec08d80707b2b2173f7b7928c8` | `conversation_flow_fa199369c98f` |
