# G7 — Staged Inbound Verification: Execution Checklist

> Prepared 2026-12-23 for the live Phase 3 release (Inbound `e71b95c`, migration `0005` applied).
> **Nothing in this document has been run against a real caller.** It is the operator sheet for the
> [staged test plan](inbound-staged-test-plan.md); that plan remains the source of truth for each scenario's script.
> Every SQL statement below is a single read-only `SELECT`, checked against the production schema on 2026-12-23.

## 1. Entry gate — ALL must be true before the first call

| # | Condition | Evidence to record |
|---|---|---|
| E1 | Written go-ahead from the release owner for **this window** (start/end time, UTC) | message/link |
| E2 | Approved **QA test guest** exists in Guided Boost (name, `TG_PHONE`, `TG_EMAIL`, has a booking) and is **not a real customer** | lead id (no PII in the log) |
| E3 | **SG-1**: the test guest's owner/assigned-agent email is an **internal inbox you control** | inbox owner |
| E4 | **SG-4** stop rule read by every tester (§4) | names |
| E5 | **Shreyas's QA safeguards** received and applied (not in this repo yet — attach them here) | link |
| E6 | Testers have `CALLER_UNKNOWN` (a phone **not** in Guided Boost) and `TG_PHONE` | — |
| E7 | Production healthy: `/health` + `/health/ready` 200; Watchdog `HEALTHY`; no `calls_in_progress` (W0) | W0 output |
| E8 | Baseline **W0** recorded (§2) | W0 output incl. `t0` |

**Scenario status (unchanged from the staged plan):** S1–S4 allowed (SG-1). S5 only after its pre-check
(`TG_EMAIL` already a lead owned by the internal test owner). **S6 EXCLUDED until SG-3** (creates a new lead,
DR-7). **S7 EXCLUDED until SG-2** (books with a real consultant, DR-6). Excluded scenarios are recorded
"not run (DR-7)" / "not run (DR-6)" and do **not** fail G7.

## 2. Baseline (run immediately before the first call; record `t0`)

Project `wispy-art-07654907`, branch `production` (`br-damp-tooth-a1sbbasq`), database `neondb`.

```sql
-- W0
SELECT now() AS t0,
       (SELECT count(*) FROM inbound_calls) AS calls_total,
       (SELECT count(*) FROM inbound_issue_deliveries) AS ledger_rows,
       (SELECT count(*) FROM inbound_calls WHERE lead_created) AS leads_created_total,
       (SELECT count(*) FROM inbound_calls WHERE booking_status IN ('ATTEMPTED', 'CONFIRMED')) AS bookings_total,
       (SELECT count(*) FROM inbound_calls WHERE status NOT IN ('ENDED', 'ANALYZED')) AS calls_in_progress;
```

Reference values on 2026-12-23 19:16 UTC: `calls_total 12`, `ledger_rows 0`, `leads_created_total 10`
(historical), `bookings_total 3` (historical), `calls_in_progress 0`. Only **changes after `t0`** matter.

## 3. Expected database changes per scenario

Per call, use the staged plan's §3 queries with the Retell `call_id`. Expected end state after
`call_analyzed` + CRM delivery (allow ~2 minutes):

| Scenario | `inbound_calls` row | `call_events` (must include) | `inbound_issue_deliveries` | Must **not** happen |
|---|---|---|---|---|
| S1 unknown phone → email re-identify | 1 row, `status ANALYZED`, `caller_type EXISTING_*`, `lead_created false`, `booking_status NONE` | phone lookup: `CALLER_IDENTIFIED` + `NEW_CALLER`; email lookup: `CALLER_IDENTIFIED` + `EXISTING_CALLER` + `LEAD_RESOLVED`; then `CRM_UPDATED` | 0 rows unless an issue was logged | `LEAD_CREATED` |
| S2 phone-verified booked guest | 1 row, `caller_type EXISTING_CUSTOMER` (or `EXISTING_LEAD`), `lead_created false` | `CALLER_IDENTIFIED`, `EXISTING_CALLER`, `LEAD_RESOLVED`, `CRM_UPDATED` | 0 unless issue logged | `LEAD_CREATED`, trip/payment read to an unverified caller |
| S3 urgent live-agent request | 1 row, `urgency URGENT`, `lead_created false` | `EXISTING_LEAD_ISSUE` (detail `"delivery":"sent"`, `"leadCreated":false`), `URGENT_ESCALATION` | **1** row: `status sent`, `attempts 1`, `uncertain false`, `kind` set | a 2nd escalation email |
| S4 repeat of S3 in the same call | same row as S3 | additionally `ISSUE_DEDUPLICATED` | **still 1** row for that issue | `ISSUE_POSSIBLE_DUPLICATE`, a 2nd Guided Boost issue |
| S5 existing lead returned | 1 row, `inquiry_status SENT`, `lead_created false` | `LEAD_RESOLVED` | 0 | `LEAD_CREATED` (→ SG-4 stop) |
| S6 / S7 | — **excluded** — | — | — | — |

All rows: `crm_updated_at` and `call_record_sent_at` become non-null.

## 4. Stop rule (SG-4) — stop the window and report if ANY of these appear

```sql
-- W1: every call created since t0 (each retell_call_id must be one of YOUR test calls)
SELECT retell_call_id, brand, status, caller_type, lead_created, inquiry_status, booking_status, urgency,
       (crm_updated_at IS NOT NULL) AS crm_updated, (call_record_sent_at IS NOT NULL) AS call_record_sent
FROM inbound_calls WHERE created_at >= '<t0>' ORDER BY created_at;

-- W2: issue ledger since t0 (expect only S3 rows: status 'sent', attempts 1, uncertain false)
SELECT retell_call_id, kind, urgency, status, attempts, uncertain, sent_at
FROM inbound_issue_deliveries WHERE created_at >= '<t0>' ORDER BY created_at;

-- W3: forbidden / error events since t0 (expect 0 rows)
-- (also catches an issue whose Guided Boost response reported a newly created lead)
SELECT retell_call_id, event_type, is_error, left(detail::text, 120) AS detail, at
FROM call_events
WHERE at >= '<t0>'
  AND (is_error OR event_type IN ('LEAD_CREATED', 'BOOKING_ATTEMPTED', 'BOOKING_CONFIRMED', 'BOOKING_FAILED',
       'ISSUE_POSSIBLE_DUPLICATE', 'CRM_NOTE_POSSIBLE_DUPLICATE', 'ISSUE_REDELIVERY_ATTEMPTED',
       'CRM_UPDATE_FAILED', 'ERROR')
       OR (event_type = 'EXISTING_LEAD_ISSUE' AND detail->>'leadCreated' = 'true'))
ORDER BY at;
```

**Stop immediately** (then alert the Guided Boost owner before anything else) if:
- W1 shows a `retell_call_id` that is not one of the testers' calls (a real caller during the window is fine, but
  must not be confused with a test — note it and exclude it);
- any W1 test row has `lead_created = true` or `booking_status <> 'NONE'` (DR-7 / DR-6);
- W2 shows `uncertain = true`, `attempts > 1`, or more than one row for the S3/S4 issue;
- W3 returns **any** row;
- a real consultant or salesperson receives any email, or the agent reads trip/payment details to an unverified caller.

## 5. Exit / recording

G7 **passes** when S1–S4 (and S5 if its pre-check passed) pass for **both** brands, W1–W3 are clean, and every
excluded scenario is recorded as "not run". Record: window, testers, each `call_id` with PASS/FAIL, W0–W3
outputs, and the Guided Boost cleanup confirmation (staged plan §6).

G7 does **not** require or permit: test emails from the Watchdog, outbound calls, Retell publishing, or any
database write by the operator.
