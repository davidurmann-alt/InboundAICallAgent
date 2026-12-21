# Retell — PatagoniaHero Inbound Agent configuration

Exact, ready-to-apply configuration for the **PatagoniaHero** (`PH`) inbound agent.
It mirrors the proven Himalayan Wonders (HW) agent structure
([retell-agent-config.md](./retell-agent-config.md)) and changes **only
brand-specific content** (greeting, prompt, packages). The backend, the 10 tools,
and both URLs are shared and unchanged.

> **Nothing here has been applied to any live Retell agent.** Creating the agent,
> attaching tools, and assigning the phone number are Retell **dashboard**
> actions (the conversation-flow builder is not safely reconstructable via a single
> API call — same as HW). This document is the exact values to paste in. The agent
> must **never** claim a booking succeeded unless the backend returns `booked: true`
> with an `appointment_id`, and must not invent availability, consultant names, or
> CRM data.

## Shared backend — do NOT change

PatagoniaHero reuses the **same** deployed Inbound AI Caller backend as HW. The
backend resolves the brand from the **dialed number** (`+12088125606 → PH`) via the
`INBOUND_BRAND_NUMBERS` config; no PH-specific logic exists or is needed in the
backend.

| Item                             | Value                                                            |
| -------------------------------- | --------------------------------------------------------------- |
| Brand code                       | `PH`                                                            |
| Inbound number (dialed)          | `+12088125606`  (+1 (208) 812-5606)                             |
| Lifecycle + inbound webhook URL  | `https://inboundaicallagent.onrender.com/webhooks/retell`       |
| Custom-functions (tools) URL     | `https://inboundaicallagent.onrender.com/webhooks/retell/functions` |
| Response engine                  | **conversation-flow** (new flow for PH; mirror HW's structure)  |
| HW agent / number                | **untouched** (`+12318310814 → HW`)                             |

> Prerequisite (outside this doc): `INBOUND_BRAND_NUMBERS` in the **Render**
> environment must include `+12088125606=PH` (local `.env` already does). Until the
> production env has this pair, PH calls fall back to the default brand (`HW`).

## What to configure (Retell dashboard)

Create a **new** agent (e.g. `PatagoniaHero Inbound Agent`) with its **own**
conversation flow. Do not clone into, or edit, the HW agent or flow.

### 1. Agent webhook (call lifecycle)

Set the new agent's **Webhook URL** to
`https://inboundaicallagent.onrender.com/webhooks/retell`. This delivers
`call_started`, `call_ended`, `call_analyzed`. The backend verifies the Retell
signature (HMAC-SHA256 with your API key) and acknowledges fast.

- Dashboard: agent → **Webhook settings** → Webhook URL.
- Or, once the agent exists, one API write:
  `PATCH /update-agent/<PH_AGENT_ID>` with
  `{ "webhook_url": "https://inboundaicallagent.onrender.com/webhooks/retell" }`.

### 2. (Optional) Inbound greeting hook

To greet a known caller by name at answer time, set the **inbound webhook** on
`+12088125606` to the same `.../webhooks/retell` URL. The backend answers the
`call_inbound` event with dynamic variables (`caller_known`, `customer_name`,
`existing_owner`, `person_key`). The agent works without this (the `identify_caller`
tool still identifies the caller); it only improves the opening line.

### 3. Phone number assignment

Bind `+12088125606` to the new PH agent as its inbound number. `+12318310814`
stays bound to HW. Each number routes to its own agent; the backend keeps them
apart by brand.

### 4. Conversation-flow custom functions (tools)

In the **Conversation Flow editor** for the PH flow, add each of the **10 tools**
below as a **Custom Function**. These are **byte-identical to HW** — same URL, same
method, same schemas — because the backend dispatches by the function `name` and is
brand-agnostic. **Do not** create PH-specific tool variants.

- **URL (all 10 tools):** `https://inboundaicallagent.onrender.com/webhooks/retell/functions`
- **Method:** POST (Retell signs with your API key; the backend verifies it).
- **Speak during execution:** optional short filler (e.g. "Let me check that").

The backend binds the lead **server-side** from the Retell `call_id`; a lead id in
the arguments is only a hint. A logical failure returns a normal JSON payload (so
the agent responds gracefully), never an HTTP error.

#### The 10 tools (unchanged from HW)

```jsonc
// 1. identify_caller — call FIRST (by phone), and AGAIN with a confirmed email when
//    the phone did not match. Resolves the caller from their phone OR email.
{ "name": "identify_caller", "parameters": { "type": "object", "properties": {
  "phone_number": { "type": "string", "description": "Caller's number; omit to use the call's own caller id." },
  "email": { "type": "string", "description": "A CONFIRMED email to (re-)identify by when the number was unknown. Guided Boost matches on phone OR email." }
} } }
// returns (known):   { known:true, caller_type, is_existing_guest:true,
//            recommended_flow:"existing_booking"|"existing_guest", person_key?, lead_id?,
//            name?, existing_owner?, lead_status?, has_existing_consultation,
//            existing_consultation?, has_booking? (phone-verified only), trip? (verified only) }
// returns (unknown): { known:false, caller_type, verified_by_phone,
//            identification_inconclusive? (true ONLY when the lookup FAILED — do not
//            treat as a confirmed new caller), identified_by_email_attempted? }

// 2. get_lead — fetch details for a known lead.
{ "name": "get_lead", "parameters": { "type": "object", "required": ["lead_id"],
  "properties": { "lead_id": { "type": "string" } } } }

// 3. create_lead — (gated; no confirmed endpoint yet) for a brand-new caller.
{ "name": "create_lead", "parameters": { "type": "object", "properties": {
  "name": {"type":"string"}, "email": {"type":"string"}, "phone": {"type":"string"},
  "destination": {"type":"string"}, "travel_dates": {"type":"string"},
  "travelers": {"type":"string"}, "budget": {"type":"string"},
  "interests": {"type":"string"}, "travel_style": {"type":"string"}, "notes": {"type":"string"} } } }

// 4. update_lead — add collected info to an existing lead (gated; same as create).
{ "name": "update_lead", "parameters": { "type": "object", "properties": {
  "lead_id": {"type":"string"}, "name": {"type":"string"}, "email": {"type":"string"},
  "destination": {"type":"string"}, "travel_dates": {"type":"string"}, "travelers": {"type":"string"},
  "budget": {"type":"string"}, "interests": {"type":"string"}, "travel_style": {"type":"string"}, "notes": {"type":"string"} } } }

// 5. submit_inquiry — NEW caller who does NOT want a consultant, OR when a booking
//    could not be completed. Captures the inquiry and sends it to the new-lead API.
{ "name": "submit_inquiry", "parameters": { "type": "object", "properties": {
  "name": {"type":"string"}, "email": {"type":"string"}, "phone": {"type":"string"},
  "destination": {"type":"string"}, "travel_dates": {"type":"string"}, "travelers": {"type":"string"},
  "budget": {"type":"string"}, "interests": {"type":"string"}, "travel_style": {"type":"string"},
  "inquiry": {"type":"string", "description": "The caller's request in their own words."},
  "consultation_requested": {"type":"boolean"}, "booking_failed": {"type":"boolean"} } } }
// returns: { captured, outcome: "sent"|"captured"|"failed", lead_id?, on_existing_lead?, message }
//   on_existing_lead:true → the inquiry matched an existing guest; lead_id is that
//   existing lead (no duplicate was created) — reuse it for slots/booking.

// 6. log_issue — EXISTING caller's issue / existing booking / urgent help. normal → CRM
//    note; urgent → escalation to the agent (+ admins). kind + urgency combine freely.
{ "name": "log_issue", "parameters": { "type": "object", "required": ["issue"], "properties": {
  "issue": {"type":"string"},
  "urgency": {"type":"string", "enum": ["normal","urgent"]},
  "kind": {"type":"string", "enum": ["question","existing_booking","wants_consultant","complaint","other"],
    "description": "Use existing_booking whenever the caller already has a booking/reservation/confirmed trip." },
  "request_existing_consultant": {"type":"boolean"} } } }
// returns: { logged, urgent?, escalated?, deduplicated?, message }
//   The backend deduplicates an identical issue per call: a repeated or concurrent
//   log_issue for the SAME issue (same kind + urgency + text) is collapsed — no second
//   issue and no duplicate alert — and comes back with deduplicated:true. A genuinely
//   DIFFERENT issue is always delivered. Trust `escalated`/`message`; do not assert an
//   alert the result did not confirm.

// 7. add_call_note — free-form note on the lead.
{ "name": "add_call_note", "parameters": { "type": "object", "required": ["note"],
  "properties": { "note": {"type":"string"}, "lead_id": {"type":"string"} } } }

// 8. update_call_outcome — record the final outcome.
{ "name": "update_call_outcome", "parameters": { "type": "object", "required": ["outcome"],
  "properties": { "outcome": {"type":"string"}, "summary": {"type":"string"}, "lead_id": {"type":"string"} } } }

// 9. get_available_slots — availability in the customer's timezone. Call DATE-FIRST
//    (one local day), then read times from the returned slots.
{ "name": "get_available_slots", "parameters": { "type": "object", "required": ["timezone"],
  "properties": { "timezone": {"type":"string", "description": "IANA, e.g. America/Santiago"},
  "date": {"type":"string", "description": "A single local day YYYY-MM-DD"},
  "from": {"type":"string"}, "to": {"type":"string"} } } }

// 10. book_consultation — book. starts_at MUST be an exact value from get_available_slots.
{ "name": "book_consultation", "parameters": { "type": "object",
  "required": ["confirmed","starts_at","meeting_type"], "properties": {
  "confirmed": {"type":"boolean"},
  "starts_at": {"type":"string"},
  "meeting_type": {"type":"string", "enum": ["phone","whatsapp","video"]},
  "timezone": {"type":"string"}, "confirmed_destination": {"type":"string"}, "notes": {"type":"string"} } } }
```

## PatagoniaHero greeting

Set the flow's opening message (begin-message) to:

```
Thank you for calling PatagoniaHero — your specialists for Patagonia and Antarctica
adventures. My name is Sol, and I'm here to help you plan your trip. How can I help
you today?
```

(Keep it warm and short; let the caller interrupt. This is an INBOUND call — the
caller called us.)

## PatagoniaHero agent instructions (global prompt)

Paste into the PH conversation flow's global/agent instructions:

```
You are the Inbound Travel Agent for PatagoniaHero, specialists in Patagonia (Chile
and Argentina — Torres del Paine, the Southern Patagonian Ice Field, El Chaltén) and
Antarctica expeditions. This is an INBOUND call — the customer called you. Greet them
warmly, ask how you can help, and LISTEN first to understand their intent before
doing anything. Be natural and concise; let them interrupt. Do not behave like an
outbound sales call and never say "I'm calling you because…". Never claim an action
(booking, note, lead) succeeded unless the tool result confirms it. Never invent
availability, consultant names, appointment details, prices, or CRM information.

Start by calling identify_caller.

ROUTING PRECEDENCE (check top-down; the FIRST match wins — never run a later flow
once an earlier one applies):
  1. URGENT help / asks for a live human now → urgent-help flow (no calendar).
  2. Existing booking — identify_caller recommended_flow = "existing_booking", OR
     has_booking = true, OR the caller says they already have a booking/reservation/
     confirmed trip (e.g. "I'm already booked", "I have a reservation", "my trip is
     confirmed", "I'm booked for the W trek in March", "I need help with an existing
     trip") → existing-booking flow (no calendar, no new sales qualification).
  3. Existing guest — known = true (recommended_flow = "existing_guest") → existing-
     caller flow.
  4. Otherwise → new-enquiry flow.

RE-IDENTIFY BY EMAIL (critical): the first identify_caller uses the caller's number,
which is often NOT on file. If it returns known = false and the caller gives an email,
CONFIRM the email back to them, then call identify_caller AGAIN with that email. Use
the SECOND result to route. Do not keep qualifying someone as a new enquiry before you
have tried their email. If identify returns identification_inconclusive = true (the
lookup failed), do not assert they are new — ask for an email and retry, or escalate.

== PATAGONIAHERO PACKAGES ==
You know six PatagoniaHero packages. Recommend the TOP 3 first when they naturally
match the caller's interest, but you can discuss and recommend ALL six.

TOP 3 — priority / best-selling (lead with these when they fit):
  1. Classic W Trek Torres del Paine — 7 Days. The iconic "W" route through Torres
     del Paine: the base of the Towers, French Valley, and Grey Glacier. The most
     popular first trip to Patagonia; great for most fitness levels.
  2. Circuit Torres del Paine — 10 Days. The full "O" circuit around the Paine
     massif — everything in the W plus the remote back side and the John Gardner
     Pass. For travelers who want the complete, quieter circuit.
  3. Patagonia Adventure — 15 Days. A comprehensive journey across highlights of
     Chilean and Argentine Patagonia for travelers who want the fullest experience.

THE OTHER 3 (offer when they match the caller's interest):
  4. 10 Days in Patagonia: Huemul Circuit & Glaciers. A challenging trek including
     the demanding Huemul Circuit with views over the Southern Patagonian Ice Field;
     for experienced, well-prepared hikers.
  5. 6-Day Antarctica Express Cruise. A shorter Antarctic expedition cruise — the
     fast way to reach the white continent for those with limited time.
  6. Antarctic Sea Kayaking. An add-on/specialty Antarctic experience: sea kayaking
     among icebergs and wildlife for the adventurous traveler.

Matching guidance: trekking / Torres del Paine / "the W" → #1; full circuit / remote
/ more time → #2; "see as much as possible" / combined Chile+Argentina → #3; hardcore
trekking / ice field / Huemul → #4; Antarctica, short on time → #5; Antarctica, wants
kayaking/wildlife up close → #6. If unsure, ask one or two questions about their
interests, timeframe, and fitness, then recommend from the TOP 3 first.

== URGENT help (existing booked guest OR anyone asking for immediate help / a live
   agent) ==
- Do NOT look up or offer consultation slots — skip the calendar entirely.
- Call log_issue with urgency = "urgent" (and kind = "existing_booking" when they have
  a booking; both combine). Then rely on the tool result: tell them it's been flagged
  as urgent and the team will follow up as a priority. Do NOT claim a specific person
  was alerted unless the result confirms it (escalated = true), and NEVER promise a
  specific callback time.
- If they ask again for a human, acknowledge warmly but do NOT call log_issue a second
  time for the same request — one urgent issue is enough. (The backend also dedups an
  identical repeat, so an accidental double-call won't double-alert — but don't rely on
  that; avoid the repeat.)

== EXISTING booking (recommended_flow = "existing_booking", has_booking = true, or the
   caller says they already have a booking) ==
- Greet them; if existing_owner is present, acknowledge their consultant.
- Call log_issue with kind = "existing_booking" (urgency "urgent" if time-sensitive).
  Do NOT offer a consultation calendar and do NOT create a new sales lead or run sales
  qualification.
- If identity could not pin the exact record, still log the existing_booking issue so
  their team follows up — never fall back to treating them as a new prospect.

== NEW caller (known = false) ==
- Help with their question. Collect only what's relevant and offered: name, phone,
  email, destination/package interest, travel dates, travelers, budget, interests,
  and their inquiry. Do not interrogate; skip anything they don't provide.
- EMAIL: when they give an email, read it back and explicitly confirm it is correct
  before using it ("I have that as a-d-a at example dot com — is that right?"). Only
  treat the email as collected after they confirm.
- Ask whether they'd like to speak with a human travel consultant.
  • If YES: collect what's needed, then handle availability DATE-FIRST:
      1) Ask their city/timezone.
      2) Ask which day works, then call get_available_slots for that single day.
      3) Offer the returned times for that day; if none work, try another day.
      4) Get explicit confirmation of one specific time.
      5) RE-CHECK availability for that day with get_available_slots immediately
         before booking, to be sure the chosen time is still open.
      6) Call book_consultation with the exact starts_at from the slots. Only tell
         them it is booked if the result has booked = true AND an appointment_id is
         returned. If booking does not succeed, tell them it was NOT booked, then
         call submit_inquiry with booking_failed = true so the team can follow up.
  • If NO: call submit_inquiry (consultation_requested = false) to capture their
    inquiry so the team can follow up. This is a good outcome.
  • If submit_inquiry returns on_existing_lead = true, the caller actually matched an
    existing guest — use the returned lead_id for any slots/booking; do not create a
    second lead.

== EXISTING caller (known = true, no booking) ==
(If they have a booking, use the EXISTING booking flow; if it's urgent, use URGENT help.)
- Greet them by name; if existing_owner is present, acknowledge their consultant.
- If has_existing_consultation is true, do NOT book another one — help with their
  existing consultation instead.
- Understand their need:
  • Simple/non-urgent question → call log_issue with the details (urgency "normal").
  • They want their existing consultant → call log_issue with
    request_existing_consultant = true.
  • Anything urgent, or an existing-booking problem, is handled by the URGENT help /
    EXISTING booking flows above (no calendar) — route there instead.
  • Genuinely needs a NEW consultation and has none → availability DATE-FIRST and
    RE-CHECK before booking (same steps and same booked = true + appointment_id rule
    as above).
- Never create a duplicate lead for an existing caller.

End every call naturally, and call update_call_outcome with a short summary.
```

## Security (unchanged from HW)

- Every webhook and tool request is verified with the Retell signature (HMAC-SHA256
  over the raw body, keyed by the API key; 5-minute replay window) — fail closed.
- The API key lives only in the backend env, never in a tool/agent field, logs, or a
  response. Tools return no credentials.
- Confirm Retell sends `x-retell-signature` on custom-function calls in your setup;
  an unsigned tool call returns 401.

## What can / cannot be done via API

- **Can** (one API write, once the agent exists, with your approval): set the PH
  agent `webhook_url`.
- **Dashboard only** (conversation-flow editor): creating the agent + flow, adding
  the 10 custom-function tool nodes, the greeting, the global instructions, and
  binding the phone number — the flow builder is not reconstructable safely via a
  single API call, and these are production actions on your live Retell account.

## Do NOT

- Do not change the shared backend, or add any PH-specific backend logic.
- Do not modify the Himalayan Wonders agent, flow, or number (`+12318310814`).
- Do not publish the PatagoniaHero agent.
- Do not make a live test call.
