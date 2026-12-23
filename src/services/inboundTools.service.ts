import { env, requireGuidedBoostConfig, type Env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { normalizeTimezone } from '../lib/timezone.js';
import { normalizePhoneToE164 } from '../lib/phone.js';
import { matchRetellSignature } from '../integrations/retell/webhookVerify.js';
import {
  addCallNoteArgsSchema,
  bookConsultationArgsSchema,
  createLeadArgsSchema,
  functionRequestSchema,
  getAvailableSlotsArgsSchema,
  getLeadArgsSchema,
  identifyCallerArgsSchema,
  logIssueArgsSchema,
  readFunctionArgs,
  submitInquiryArgsSchema,
  TOOL,
  updateCallOutcomeArgsSchema,
  updateLeadArgsSchema,
  type FunctionRequest,
} from '../integrations/retell/functionSchemas.js';
import {
  BookingStatus,
  CallOutcome,
  LifecycleEvent,
  Urgency,
  type CallRecord,
  type CallOutcomeName,
} from '../domain/call.js';
import { callRepository, type CallRepository } from '../repositories/callRepository.js';
import { resolveBrand } from '../lib/brand.js';
import { GuidedBoostClient } from '../integrations/guidedBoost/client.js';
import { GuidedBoostError } from '../integrations/guidedBoost/errors.js';
import {
  identifyCaller,
  type CallerPayment,
  type CallerTrip,
} from './callerIdentification.service.js';
import { bookConsultation, getAvailableSlots } from './booking.service.js';
import { submitInquiry } from './inquiry.service.js';
import { submitIssue } from './issue.service.js';

/**
 * Backend functions ("tools") the inbound Retell agent calls during a conversation.
 *
 * Security model, mirroring CallScheduler's booking tool:
 *   1. The request is authenticated with the SAME `x-retell-signature` scheme as
 *      the webhook, fail closed.
 *   2. The call is bound SERVER-SIDE from `call.call_id`; a lead id in the model's
 *      `args` is accepted only as a hint and never lets the agent act on an
 *      unrelated lead's data in a way we did not ourselves establish.
 *   3. A logical failure (missing info, no availability, booking rejected) is
 *      returned to the agent as a normal result payload so it can respond
 *      gracefully — not as an HTTP error.
 *
 * A booking is reported to the caller as successful ONLY when the backend returns
 * `booked === true`.
 */

export interface ToolRequestInput {
  rawBody: string;
  signature: string | undefined;
  apiKey?: string | undefined;
  /**
   * The OLD key during a zero-downtime rotation, already filtered for expiry by
   * `activePreviousRetellKey()`. Undefined outside a rotation.
   */
  previousApiKey?: string | undefined;
  now?: number;
  repo?: CallRepository;
  client?: GuidedBoostClient;
  config?: Env;
}

export type ToolResult =
  | { status: 'misconfigured' }
  | { status: 'unauthorized' }
  | { status: 'bad_request'; reason: string }
  | { status: 'ok'; name: string; payload: Record<string, unknown> };

export async function processToolRequest(input: ToolRequestInput): Promise<ToolResult> {
  const apiKey = input.apiKey ?? env.RETELL_API_KEY;
  const repo = input.repo ?? callRepository;
  const config = input.config ?? env;

  if (!apiKey) return { status: 'misconfigured' };
  if (!input.signature) return { status: 'unauthorized' };

  const keySlot = matchRetellSignature(
    input.rawBody,
    input.signature,
    { primary: apiKey, previous: input.previousApiKey },
    {
      timeoutMs: config.RETELL_WEBHOOK_REPLAY_WINDOW_MS,
      ...(input.now === undefined ? {} : { now: input.now }),
    },
  );
  if (keySlot === null) return { status: 'unauthorized' };
  if (keySlot === 'previous') {
    logger.warn({ keySlot, route: 'tools' }, 'retell signature verified with PREVIOUS api key');
  }

  let json: unknown;
  try {
    json = JSON.parse(input.rawBody);
  } catch {
    return { status: 'bad_request', reason: 'body is not valid JSON' };
  }

  const parsed = functionRequestSchema.safeParse(json);
  if (!parsed.success) {
    return { status: 'bad_request', reason: 'payload did not match the expected shape' };
  }
  const request = parsed.data;
  const name = request.name ?? '';

  // Bind the call SERVER-SIDE (create the record if the tool fired before the
  // call_started webhook was processed — ordering is not guaranteed). Resolve the
  // brand from the dialled number available on this request; persisted once.
  const record = await repo.createOrGetInbound({
    retellCallId: request.call.call_id,
    agentId: request.call.agent_id ?? undefined,
    inboundNumber: request.call.to_number ?? undefined,
    callerNumber: request.call.from_number ?? undefined,
    brand: resolveBrand(request.call.to_number ?? undefined),
  });

  await repo.recordLifecycle(record.retellCallId, LifecycleEvent.TOOL_CALLED, { tool: name });
  logger.info({ retellCallId: record.retellCallId, tool: name }, 'inbound tool called');

  const client = input.client;
  const payload = await dispatch(name, request, record, repo, client);
  return { status: 'ok', name, payload };
}

async function dispatch(
  name: string,
  request: FunctionRequest,
  record: CallRecord,
  repo: CallRepository,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const rawArgs = readFunctionArgs(request);

  switch (name) {
    case TOOL.IDENTIFY_CALLER:
      return identifyCallerTool(rawArgs, record, repo, client);
    case TOOL.GET_LEAD:
      return getLeadTool(rawArgs, record, client);
    case TOOL.CREATE_LEAD:
      return createLeadTool(rawArgs, record, repo, client);
    case TOOL.UPDATE_LEAD:
      return updateLeadTool(rawArgs, record, repo, client);
    case TOOL.SUBMIT_INQUIRY:
      return submitInquiryTool(rawArgs, record, repo, client);
    case TOOL.LOG_ISSUE:
      return logIssueTool(rawArgs, record, repo, client);
    case TOOL.ADD_CALL_NOTE:
      return addCallNoteTool(rawArgs, record, client);
    case TOOL.UPDATE_CALL_OUTCOME:
      return updateCallOutcomeTool(rawArgs, record, repo);
    case TOOL.GET_AVAILABLE_SLOTS:
      return getSlotsTool(rawArgs, record, repo, client);
    case TOOL.BOOK_CONSULTATION:
      return bookTool(rawArgs, record, repo, client);
    default:
      return { error: `unsupported tool "${name || '(none)'}"` };
  }
}

/**
 * Every tool runs while the caller is on the line, so the Guided Boost client used
 * by the tools is INTERACTIVE — a short timeout and NO retries — exactly like the
 * booking slot lookup and caller identification. A slow/failing upstream degrades
 * to a graceful spoken fallback in one bounded attempt rather than stacking the
 * default retry budget (up to ~maxRetries × timeout ≈ 40s) of silence onto the
 * call. (The write tools are single-shot regardless; this bounds the retried GET,
 * e.g. get_lead.)
 */
const INTERACTIVE_TOOL_TIMEOUT_MS = 8_000;

function gbClient(injected: GuidedBoostClient | undefined): GuidedBoostClient | null {
  if (injected) return injected;
  try {
    const config = requireGuidedBoostConfig();
    return new GuidedBoostClient({
      config: { ...config, timeoutMs: INTERACTIVE_TOOL_TIMEOUT_MS, maxRetries: 0 },
    });
  } catch {
    return null;
  }
}

// --- tools -------------------------------------------------------------------

/**
 * The ONLY lead a tool may read or write: the lead the SERVER resolved for this call
 * (via identify_caller / submit_inquiry). The model's `lead_id` arg is untrusted input —
 * a caller can talk the agent into passing anyone's id — so it is accepted only when it
 * equals the call's own lead; any other value is refused and logged (SEC-2 / SEC-3).
 */
function resolveCallLead(
  record: CallRecord,
  argLeadId: string | undefined,
  tool: string,
): { leadId: string } | { refused: 'no_lead' | 'foreign_lead' } {
  if (!record.leadId) return { refused: 'no_lead' };
  if (argLeadId !== undefined && argLeadId !== record.leadId) {
    logger.warn(
      { retellCallId: record.retellCallId, tool },
      'tool refused a lead id that is not this call\u2019s own lead',
    );
    return { refused: 'foreign_lead' };
  }
  return { leadId: record.leadId };
}

async function identifyCallerTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  repo: CallRepository,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = identifyCallerArgsSchema.safeParse(rawArgs);
  // SEC-1: only the TELECOM caller id (from Retell, server-side) can VERIFY a caller.
  // A number the caller merely says (the model's `phone_number` arg) may still be used
  // to IDENTIFY them, but Guided Boost can only judge the number we send it, so a
  // spoken number must never count as phone verification. An unparseable spoken
  // number falls back to the caller id instead of silently skipping the lookup.
  const callerId = normalizePhoneToE164(record.callerNumber ?? null);
  const spoken =
    args.success && args.data.phone_number ? normalizePhoneToE164(args.data.phone_number) : null;
  const phone = spoken !== null && spoken !== callerId ? spoken : (callerId ?? undefined);
  const phoneIsCallerId = callerId !== null && phone === callerId;
  // A CONFIRMED email lets the agent re-identify a caller whose NUMBER was unknown
  // (the Dec 5 failure: known guest calling from an unrecognised phone). Guided Boost
  // matches on phone OR email, so both are passed when available.
  const email = args.success ? args.data.email : undefined;
  // Retain the email locally so the end-of-call note / inquiry keeps it even if the
  // lookup finds nothing (never lose what the caller told us).
  if (email) await repo.mergeCollectedInfo(record.retellCallId, { email });

  // ONE authoritative Guided Boost call resolves identity, owner, newest lead,
  // booking/consultation state and phone-verification together. Brand is resolved
  // from the DIALED number; `phone` (below) is the caller's OWN number.
  const looked = await identifyCaller(phone, {
    ...(client ? { client } : {}),
    brand: record.brand,
    ...(email ? { email } : {}),
  });
  // Honour Guided Boost's phone verification ONLY when the number it judged is the
  // telecom caller id. Otherwise the caller is at most identified, never verified, and
  // booking/trip/payment details stay withheld below.
  const identity = { ...looked, verifiedByPhone: looked.verifiedByPhone && phoneIsCallerId };
  const known = identity.known;

  const patch: Parameters<CallRepository['update']>[1] = { callerType: identity.callerType };
  if (identity.personKey) patch.personKey = identity.personKey;
  if (identity.leadId) {
    patch.leadId = identity.leadId;
    patch.leadResolved = true;
  }
  if (identity.salesAgentName) patch.ownerName = identity.salesAgentName;
  if (identity.salesAgentEmail) patch.ownerEmail = identity.salesAgentEmail;
  // Persist the consultation guard so book_consultation refuses a duplicate even
  // for an unverified caller (server-side enforcement, regardless of what the agent
  // is told).
  if (identity.hasExistingConsultation) patch.hasExistingConsultation = true;
  await repo.update(record.retellCallId, patch);
  if (identity.name) await repo.mergeCollectedInfo(record.retellCallId, { name: identity.name });
  await repo.recordLifecycle(record.retellCallId, LifecycleEvent.CALLER_IDENTIFIED, {
    callerType: identity.callerType,
    matched: known,
    verifiedByPhone: identity.verifiedByPhone,
    phoneSource: phone === undefined ? 'none' : phoneIsCallerId ? 'caller_id' : 'spoken',
    hasBooking: identity.hasBooking,
    hasConsultation: identity.hasExistingConsultation,
  });

  if (!known) {
    await repo.recordLifecycle(record.retellCallId, LifecycleEvent.NEW_CALLER, {
      lookupFailed: identity.lookupFailed,
      ...(email ? { triedEmail: true } : {}),
    });
    return {
      known: false,
      caller_type: identity.callerType,
      verified_by_phone: identity.verifiedByPhone,
      // A FAILED lookup (timeout / unreachable / bad response) is NOT proof the
      // caller is new. Tell the agent so it does not firmly classify them: it should
      // re-identify (e.g. after confirming an email) or escalate rather than start a
      // brand-new enquiry on a failed lookup.
      ...(identity.lookupFailed ? { identification_inconclusive: true } : {}),
      // Tells the agent an email WAS already tried (so a still-unknown result after
      // an email lookup is a genuine no-match, not a reason to ask for the email again).
      ...(email ? { identified_by_email_attempted: true } : {}),
    };
  }

  await repo.recordLifecycle(record.retellCallId, LifecycleEvent.EXISTING_CALLER, {});
  if (identity.leadId) {
    await repo.recordLifecycle(record.retellCallId, LifecycleEvent.LEAD_RESOLVED, {
      leadId: identity.leadId,
    });
  }

  // Always-safe identity fields (never payment/booking specifics).
  //
  // Routing directive: an existing guest must NOT be run through the new-enquiry
  // qualification or the consultation calendar. `recommended_flow` is derived
  // SERVER-SIDE from the match (existing_booking when the guest has a booking,
  // else existing_guest) so the agent has a deterministic switch, WITHOUT exposing
  // booking specifics to a caller who is not phone-verified (those stay gated below).
  const response: Record<string, unknown> = {
    known: true,
    caller_type: identity.callerType,
    verified_by_phone: identity.verifiedByPhone,
    has_existing_consultation: identity.hasExistingConsultation,
    is_existing_guest: true,
    recommended_flow: identity.hasBooking ? 'existing_booking' : 'existing_guest',
  };
  if (identity.personKey) response['person_key'] = identity.personKey;
  if (identity.personId) response['person_id'] = identity.personId;
  if (identity.leadId) response['lead_id'] = identity.leadId;
  if (identity.name) response['name'] = identity.name;
  if (identity.salesAgentName) response['existing_owner'] = identity.salesAgentName;
  if (identity.leadStatus) response['lead_status'] = identity.leadStatus;

  if (identity.verifiedByPhone) {
    // Verified: the caller phoned from the number on their own record, so
    // booking/payment information may be surfaced (payment carries no amounts).
    response['has_booking'] = identity.hasBooking;
    if (identity.trip) response['trip'] = compactTrip(identity.trip);
    if (identity.existingConsultationSummary) {
      response['existing_consultation'] = identity.existingConsultationSummary;
    }
    if (identity.payment) response['payment'] = compactPayment(identity.payment);
  } else {
    // NOT verified by phone: do NOT expose or confirm any booking/payment/trip
    // details. The agent should verify identity or route to the owner.
    response['details_withheld'] = true;
    response['routing'] = 'route_to_owner_unless_identity_verified';
  }

  return response;
}

async function getLeadTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = getLeadArgsSchema.safeParse(rawArgs);
  const scope = resolveCallLead(record, args.success ? args.data.lead_id : undefined, 'get_lead');
  if ('refused' in scope) {
    return {
      found: false,
      error:
        scope.refused === 'no_lead'
          ? 'No lead id is available for this call.'
          : 'I can only look up the record for this caller.',
    };
  }
  const { leadId } = scope;

  const gb = gbClient(client);
  if (!gb) return { found: false, error: 'Lead lookup is unavailable right now.' };

  try {
    const detail = await gb.getLead(leadId);
    const captured: Record<string, unknown> = detail.current ?? detail.captured ?? {};
    return {
      found: true,
      lead_id: leadId,
      ...pickString(captured, 'name'),
      ...pickString(captured, 'destination'),
      ...pickString(captured, 'lead_status'),
      ...pickString(captured, 'sales_agent'),
      ...(detail.personKey ? { person_key: detail.personKey } : {}),
    };
  } catch (error) {
    logger.warn({ err: errName(error) }, 'get_lead tool: lookup failed');
    return { found: false, error: 'I could not retrieve the lead details just now.' };
  }
}

async function createLeadTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  repo: CallRepository,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = createLeadArgsSchema.safeParse(rawArgs);
  if (!args.success) return { created: false, error: 'Some provided details were invalid.' };

  const data = args.data;

  // Always retain what the caller told us on the local call record, even if
  // Guided Boost cannot persist it — it still reaches the CRM in the end-of-call note.
  await repo.mergeCollectedInfo(record.retellCallId, collectedFrom(data));

  // Avoid duplicate creation within the same call.
  if (record.leadId) {
    return { created: false, already_exists: true, lead_id: record.leadId };
  }

  const gb = gbClient(client);
  if (!gb) return { created: false, error: 'Lead creation is unavailable right now.' };

  const phone = data.phone ?? record.callerNumber;
  const input = {
    ...(data.name ? { name: data.name } : {}),
    ...(data.email ? { email: data.email } : {}),
    ...(phone ? { phone } : {}),
    ...(data.destination ? { destination: data.destination } : {}),
    ...(data.travel_dates ? { travelDates: data.travel_dates } : {}),
    ...(data.travelers ? { travelers: data.travelers } : {}),
    ...(data.interests ? { interests: data.interests } : {}),
    ...(data.budget ? { budget: data.budget } : {}),
    ...(data.travel_style ? { travelStyle: data.travel_style } : {}),
    ...(data.notes ? { notes: data.notes } : {}),
    source: 'inbound-call',
  };

  try {
    const created = await gb.createLead(input);
    if (!created.leadId) {
      return { created: false, error: 'The lead could not be created just now.' };
    }
    const patch: Parameters<CallRepository['update']>[1] = {
      leadId: created.leadId,
      leadCreated: true,
    };
    if (created.personKey) patch.personKey = created.personKey;
    await repo.update(record.retellCallId, patch);
    await repo.recordLifecycle(record.retellCallId, LifecycleEvent.LEAD_CREATED, {
      leadId: created.leadId,
    });
    return { created: true, lead_id: created.leadId };
  } catch (error) {
    if (error instanceof GuidedBoostError && error.kind === 'unsupported') {
      // No confirmed create endpoint yet: details are kept on the call record and
      // will be written into the end-of-call note once a lead exists / is added.
      return {
        created: false,
        captured: true,
        reason: 'I’ve noted all of that; a consultant will follow up to set everything up.',
      };
    }
    logger.warn({ err: errName(error) }, 'create_lead tool: creation failed');
    return { created: false, error: 'The lead could not be created just now.' };
  }
}

async function updateLeadTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  repo: CallRepository,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = updateLeadArgsSchema.safeParse(rawArgs);
  if (!args.success) return { updated: false, error: 'Some provided details were invalid.' };

  const scope = resolveCallLead(record, args.data.lead_id, 'update_lead');
  if ('refused' in scope) {
    // The caller's details are still kept on THIS call's record; only the CRM write to
    // a lead that is not this caller's own is refused.
    await repo.mergeCollectedInfo(record.retellCallId, collectedFrom(args.data));
    return {
      updated: false,
      error:
        scope.refused === 'no_lead'
          ? 'No lead to update yet; identify or create the lead first.'
          : 'I can only update this caller’s own record.',
    };
  }
  const { leadId } = scope;

  // Always keep the locally-collected info, even if Guided Boost is unavailable.
  await repo.mergeCollectedInfo(record.retellCallId, collectedFrom(args.data));

  const gb = gbClient(client);
  if (!gb) return { updated: false, error: 'Lead update is unavailable right now.' };

  const data = args.data;
  try {
    await gb.updateLead(leadId, {
      ...(data.name ? { name: data.name } : {}),
      ...(data.email ? { email: data.email } : {}),
      ...(data.phone ? { phone: data.phone } : {}),
      ...(data.destination ? { destination: data.destination } : {}),
      ...(data.travel_dates ? { travelDates: data.travel_dates } : {}),
      ...(data.travelers ? { travelers: data.travelers } : {}),
      ...(data.interests ? { interests: data.interests } : {}),
      ...(data.budget ? { budget: data.budget } : {}),
      ...(data.travel_style ? { travelStyle: data.travel_style } : {}),
      ...(data.notes ? { notes: data.notes } : {}),
    });
    return { updated: true, lead_id: leadId };
  } catch (error) {
    if (error instanceof GuidedBoostError && error.kind === 'unsupported') {
      return {
        updated: false,
        captured: true,
        reason: 'I’ve noted that; it will be saved with the call summary.',
      };
    }
    logger.warn({ err: errName(error) }, 'update_lead tool: update failed');
    // The info is retained locally and will be included in the end-of-call note.
    return { updated: false, error: 'I noted that but could not save it to the CRM just now.' };
  }
}

async function addCallNoteTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = addCallNoteArgsSchema.safeParse(rawArgs);
  if (!args.success) return { added: false, error: 'A note is required.' };

  const scope = resolveCallLead(record, args.data.lead_id, 'add_call_note');
  if ('refused' in scope) {
    return {
      added: false,
      error:
        scope.refused === 'no_lead'
          ? 'No lead to attach the note to yet.'
          : 'I can only add notes to this caller’s own record.',
    };
  }
  const { leadId } = scope;

  const gb = gbClient(client);
  if (!gb) return { added: false, error: 'Notes are unavailable right now.' };

  try {
    await gb.addCallNote(leadId, args.data.note);
    return { added: true };
  } catch (error) {
    logger.warn({ err: errName(error) }, 'add_call_note tool: failed');
    return { added: false, error: 'I could not save that note just now.' };
  }
}

async function updateCallOutcomeTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  repo: CallRepository,
): Promise<Record<string, unknown>> {
  const args = updateCallOutcomeArgsSchema.safeParse(rawArgs);
  if (!args.success) return { recorded: false, error: 'An outcome is required.' };

  const outcome = normalizeOutcome(args.data.outcome);
  const patch: Parameters<CallRepository['update']>[1] = { outcome };
  if (args.data.summary) patch.summary = args.data.summary;
  await repo.update(record.retellCallId, patch);
  return { recorded: true, outcome };
}

async function getSlotsTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  repo: CallRepository,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = getAvailableSlotsArgsSchema.safeParse(rawArgs);
  if (!args.success) {
    return {
      available: false,
      reason: 'I need the customer’s timezone to look up available times.',
    };
  }
  if (!record.leadId) {
    return {
      available: false,
      reason: 'I need to identify or create the lead before I can look up availability.',
    };
  }

  const tz = normalizeTimezone(args.data.timezone);
  if (tz) await repo.mergeCollectedInfo(record.retellCallId, { timezone: tz });

  const result = await getAvailableSlots(
    {
      leadId: record.leadId,
      timezone: args.data.timezone,
      date: args.data.date,
    },
    client ? { client } : {},
  );
  return { ...result };
}

async function bookTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  repo: CallRepository,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = bookConsultationArgsSchema.safeParse(rawArgs);
  if (!args.success) {
    return {
      booked: false,
      reason: 'I still need the confirmed time, channel (phone/WhatsApp/video) and confirmation.',
    };
  }
  if (!record.leadId) {
    return { booked: false, reason: 'I need to create the lead before I can book a consultation.' };
  }

  // Duplicate-consultation protection: an identified existing caller who already has
  // an active appointment is not re-booked (no duplicate consultation). The agent
  // can capture any changes against the existing booking instead.
  if (record.hasExistingConsultation) {
    return {
      booked: false,
      already_has_consultation: true,
      reason:
        'You already have a consultation scheduled, so I won’t create a duplicate. I can pass along anything you need for it.',
    };
  }

  // In-call booking idempotency: if a consultation was already CONFIRMED earlier in
  // THIS call, do not place a second booking. A retried or replayed book_consultation
  // (a Retell retry, or a replay within the signature window) after a successful booking
  // must return the existing appointment, never create a duplicate. The fresh-availability
  // re-check inside bookConsultation cannot prevent a double-book on its own, because the
  // just-booked slot can still appear available (CRM availability can lag), so the only
  // reliable guard is the call's own persisted booking state.
  if (record.bookingStatus === BookingStatus.CONFIRMED && record.appointmentId) {
    return {
      booked: true,
      already_booked: true,
      appointment_id: record.appointmentId,
      meeting_type: args.data.meeting_type,
      reason: 'This consultation is already booked, so I won’t create a duplicate.',
    };
  }

  // Atomically claim THE booking for this call (Phase 3 BOOK-2). The appointment POST
  // is not idempotent: a racing duplicate (a Retell retry while the first booking is in
  // flight) or a retry after an UNCERTAIN failure (the appointment may already exist)
  // must not book again. Only one claimant proceeds; everyone else stands down.
  const claimed = await repo.claimBooking(record.retellCallId);
  if (!claimed) {
    const current = await repo.getByRetellCallId(record.retellCallId);
    if (current?.bookingStatus === BookingStatus.CONFIRMED && current.appointmentId) {
      return {
        booked: true,
        already_booked: true,
        appointment_id: current.appointmentId,
        meeting_type: args.data.meeting_type,
        reason: 'This consultation is already booked, so I won’t create a duplicate.',
      };
    }
    return {
      booked: false,
      booking_in_progress: true,
      reason:
        'This consultation booking is already being confirmed. Do not try to book again — tell the customer it will be finalised and they will receive a confirmation shortly.',
    };
  }
  await repo.update(record.retellCallId, { consultationRequested: true });
  await repo.recordLifecycle(record.retellCallId, LifecycleEvent.CONSULTATION_REQUESTED, {});
  await repo.recordLifecycle(record.retellCallId, LifecycleEvent.BOOKING_ATTEMPTED, {
    meetingType: args.data.meeting_type,
  });

  const note = buildBookingNote(args.data, record);
  const result = await bookConsultation(
    {
      leadId: record.leadId,
      confirmed: args.data.confirmed,
      startsAt: args.data.starts_at,
      meetingType: args.data.meeting_type,
      ...(args.data.timezone ? { timezone: args.data.timezone } : {}),
      ...(record.collectedInfo.timezone ? { fallbackTimezone: record.collectedInfo.timezone } : {}),
      note,
    },
    client ? { client } : {},
  );

  if (result.booked) {
    await repo.update(record.retellCallId, {
      bookingStatus: BookingStatus.CONFIRMED,
      appointmentId: result.appointment_id,
      outcome: CallOutcome.BOOKED,
    });
    await repo.mergeCollectedInfo(record.retellCallId, {
      consultationPreference: args.data.meeting_type,
    });
    await repo.recordLifecycle(record.retellCallId, LifecycleEvent.BOOKING_CONFIRMED, {
      appointmentId: result.appointment_id,
    });
    await repo.recordLifecycle(record.retellCallId, LifecycleEvent.CONSULTATION_BOOKED, {
      appointmentId: result.appointment_id,
    });
    return { ...result };
  }

  // Not booked: record WHY, so the agent can fall back to capturing the inquiry
  // (submit_inquiry) without losing the request. Never reports success.
  if (result.uncertain === true) {
    // The appointment MAY exist (timeout / 5xx / unreadable 2xx): keep the claim HELD as
    // ATTEMPTED so no retry can create a duplicate, and record it for operator review.
    await repo.update(record.retellCallId, {
      bookingFailureReason: result.reason.slice(0, 200),
    });
    await repo.recordLifecycle(record.retellCallId, LifecycleEvent.BOOKING_FAILED, {
      uncertain: true,
    });
    await repo.recordLifecycle(record.retellCallId, LifecycleEvent.CONSULTATION_NOT_BOOKED, {
      uncertain: true,
    });
    return { ...result, booking_in_progress: true };
  }
  await repo.update(record.retellCallId, {
    bookingStatus: BookingStatus.FAILED,
    bookingFailureReason: result.reason.slice(0, 200),
  });
  await repo.recordLifecycle(record.retellCallId, LifecycleEvent.BOOKING_FAILED, {});
  await repo.recordLifecycle(record.retellCallId, LifecycleEvent.CONSULTATION_NOT_BOOKED, {});
  return { ...result };
}

/**
 * Captures a new caller's inquiry and sends it to the new-lead API so the team can
 * follow up. The business path for "does not want a consultant" and "booking could
 * not be completed" — a VALID outcome, not a failure.
 */
async function submitInquiryTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  repo: CallRepository,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = submitInquiryArgsSchema.safeParse(rawArgs);
  if (!args.success) {
    return { captured: false, error: 'Some provided details were invalid.' };
  }
  const data = args.data;

  // Always retain everything on the local record first — never lose the inquiry.
  const collected = collectedFrom(data);
  if (data.inquiry) collected['inquiry'] = data.inquiry;
  await repo.mergeCollectedInfo(record.retellCallId, collected);

  const patch: Parameters<CallRepository['update']>[1] = {};
  if (data.consultation_requested === true) patch.consultationRequested = true;
  if (Object.keys(patch).length > 0) await repo.update(record.retellCallId, patch);

  // The caller is on the line: use the INTERACTIVE client (8s, no retries), never the
  // default retried client (up to 40s+ of dead air on a slow CRM). A failed inquiry is
  // recovered by the redelivery sweep, so failing fast here loses nothing (Phase 3 O1).
  const interactive = gbClient(client);
  const result = await submitInquiry(record.retellCallId, repo, {
    ...(interactive ? { client: interactive } : {}),
    brand: record.brand,
  });

  return {
    captured: true,
    outcome: result.outcome,
    ...(result.leadId ? { lead_id: result.leadId } : {}),
    ...(result.onExistingLead ? { on_existing_lead: true } : {}),
    message:
      result.outcome === 'sent'
        ? 'Your inquiry has been sent to our team; a consultant will follow up.'
        : 'I’ve captured your inquiry so our team can follow up with you.',
  };
}

/**
 * Logs an existing caller's issue to Guided Boost via the issue API (API 3), which
 * writes it to the guest's lead, emails their assigned agent (admins too when
 * urgent / when there is no agent), and creates a lead if the caller had none. This
 * is the single issue/escalation path. The caller is never told anything failed: a
 * delivery failure is preserved locally and surfaced only in the internal trace.
 */
async function logIssueTool(
  rawArgs: Record<string, unknown>,
  record: CallRecord,
  repo: CallRepository,
  client: GuidedBoostClient | undefined,
): Promise<Record<string, unknown>> {
  const args = logIssueArgsSchema.safeParse(rawArgs);
  if (!args.success) return { logged: false, error: 'An issue description is required.' };
  const { issue } = args.data;
  const urgent = args.data.urgency === 'urgent';
  // Classify: explicit kind wins; otherwise a request for the existing consultant
  // maps to wants_consultant, and everything else defaults to a question.
  const kind =
    args.data.kind ?? (args.data.request_existing_consultant ? 'wants_consultant' : 'question');

  await repo.mergeCollectedInfo(record.retellCallId, { inquiry: issue });
  const patch: Parameters<CallRepository['update']>[1] = {
    urgency: urgent ? Urgency.URGENT : Urgency.NORMAL,
  };
  if (args.data.request_existing_consultant === true) patch.requestedExistingConsultant = true;
  await repo.update(record.retellCallId, patch);

  const result = await submitIssue(
    record.retellCallId,
    repo,
    { issue, kind, urgency: urgent ? 'urgent' : 'normal' },
    { ...(client ? { client } : {}), brand: record.brand },
  );

  if (result.outcome === 'uncertain') {
    // The issue MAY already have reached the team (an uncertain delivery, now or earlier
    // in this call). It is never re-sent automatically — a re-send could duplicate the
    // agent's email — and is held for manual review. Reassure without claiming a fresh
    // alert, and steer the agent away from asking the caller to repeat it.
    return {
      logged: true,
      delivery: 'unconfirmed',
      ...(result.suppressed === true ? { deduplicated: true } : {}),
      urgent,
      message: urgent
        ? 'I’ve passed this to our team as urgent — they’ll follow up as a priority. There’s no need to repeat it.'
        : 'I’ve passed this to our team to follow up — there’s no need to repeat it.',
    };
  }

  if (result.outcome === 'failed') {
    // Preserved locally for retry; the agent still gives a reassuring response.
    return {
      logged: true,
      persisted: 'local',
      urgent,
      message: urgent
        ? 'I’ve flagged this as urgent for our team to follow up as a priority.'
        : 'I’ve noted your issue for the team to follow up.',
    };
  }

  if (result.deduplicated === true) {
    // The same issue was already submitted earlier in this call. No second issue was
    // created and no duplicate alert was sent — reassure without claiming a new alert.
    return {
      logged: true,
      deduplicated: true,
      urgent,
      message: urgent
        ? 'That’s already flagged as urgent for our team — they’ll follow up as a priority.'
        : 'That’s already on your record for the team to follow up — no need to repeat it.',
    };
  }

  return {
    logged: true,
    urgent,
    escalated: result.alertSent === true,
    message: urgent
      ? 'I’ve flagged this as urgent for our team to follow up as a priority.'
      : 'I’ve added your issue to your record for follow-up.',
  };
}

// --- helpers -----------------------------------------------------------------

function pickString(source: Record<string, unknown>, key: string): Record<string, string> {
  const value = source[key];
  return typeof value === 'string' && value.length > 0 ? { [key]: value } : {};
}

function collectedFrom(data: {
  name?: string | undefined;
  email?: string | undefined;
  destination?: string | undefined;
  travel_dates?: string | undefined;
  travelers?: string | undefined;
  interests?: string | undefined;
  budget?: string | undefined;
  travel_style?: string | undefined;
  notes?: string | undefined;
}): Record<string, string> {
  const out: Record<string, string> = {};
  if (data.name) out['name'] = data.name;
  if (data.email) out['email'] = data.email;
  if (data.destination) out['destination'] = data.destination;
  if (data.travel_dates) out['travelDates'] = data.travel_dates;
  if (data.travelers) out['travelers'] = data.travelers;
  if (data.interests) out['interests'] = data.interests;
  if (data.budget) out['budget'] = data.budget;
  if (data.travel_style) out['travelStyle'] = data.travel_style;
  if (data.notes) out['notes'] = data.notes;
  return out;
}

const OUTCOME_ALIASES: Record<string, CallOutcomeName> = {
  booked: CallOutcome.BOOKED,
  appointment_booked: CallOutcome.BOOKED,
  information_provided: CallOutcome.INFORMATION_PROVIDED,
  info: CallOutcome.INFORMATION_PROVIDED,
  callback_requested: CallOutcome.CALLBACK_REQUESTED,
  callback: CallOutcome.CALLBACK_REQUESTED,
  not_interested: CallOutcome.NOT_INTERESTED,
  no_booking: CallOutcome.NO_BOOKING,
  voicemail: CallOutcome.VOICEMAIL,
};

function normalizeOutcome(raw: string): CallOutcomeName {
  return OUTCOME_ALIASES[raw.trim().toLowerCase().replace(/\s+/g, '_')] ?? CallOutcome.UNKNOWN;
}

function buildBookingNote(
  data: {
    confirmed_destination?: string | undefined;
    notes?: string | undefined;
    meeting_type: string;
  },
  record: CallRecord,
): string {
  const lines = ['Consultation booked via inbound AI call.'];
  const dest = data.confirmed_destination ?? record.collectedInfo.destination;
  if (dest) lines.push(`Destination: ${dest}`);
  lines.push(`Channel: ${data.meeting_type}`);
  if (record.collectedInfo.travelDates) lines.push(`Dates: ${record.collectedInfo.travelDates}`);
  if (record.collectedInfo.travelers) lines.push(`Travelers: ${record.collectedInfo.travelers}`);
  if (data.notes) lines.push(`Notes: ${data.notes}`);
  return lines.join('\n');
}

function errName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** Trip summary for the agent (verified callers only). Omits empty fields. */
function compactTrip(trip: CallerTrip): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (trip.name) out['name'] = trip.name;
  if (trip.startsOn) out['starts_on'] = trip.startsOn;
  if (trip.endsOn) out['ends_on'] = trip.endsOn;
  if (trip.state) out['state'] = trip.state;
  return out;
}

/**
 * Payment summary for the agent (verified callers only). Carries NO amounts — the
 * API does not provide them — only status flags/dates. Omits null/empty fields.
 */
function compactPayment(payment: CallerPayment): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (payment.received !== undefined) out['received'] = payment.received;
  if (payment.payments !== undefined) out['payments'] = payment.payments;
  if (payment.lastPaidOn) out['last_paid_on'] = payment.lastPaidOn;
  if (payment.byCard !== undefined) out['by_card'] = payment.byCard;
  if (payment.chargedAs) out['charged_as'] = payment.chargedAs;
  return out;
}
