// src/lib/caring-contacts/sender.ts
//
// The scheduled background sender: finds the caring contacts that are due now, renders each
// patient's governed message, hands it to the message transport, and records what happened
// through the store's own dispatch writes.
//
// Like ./simulation.ts, this module holds NO rules of its own. Every decision is read from the
// module that owns it:
//   * whether anything may go out at all -> the service safety stop (`serviceStopBlocksDispatch`);
//   * which contacts may go out           -> the store's `listSendableContacts`, which already
//                                            excludes paused, draft and ended plans, suppressed and
//                                            cancelled contacts;
//   * when                                -> the contact's own `sendAt` plus the first step of the
//                                            governed retry ladder (`DEFAULT_CONTACT_RETRY_POLICY`:
//                                            attempt 1 goes out one minute after `sendAt`), and only
//                                            inside the approved AWST window on the contact's own
//                                            calendar day (`isWithinApprovedSendWindow`) -- a
//                                            contact whose window has closed is recorded missed,
//                                            never sent late;
//   * what text                           -> the plan's pathway version wording, rendered with the
//                                            patient's own preferred name and passed through
//                                            `validateGovernedMessage` (`renderGovernedMessage`).
//
// NO DOUBLE SENDS. The claim is the store's existing `startContactDispatch` transition
// (scheduled -> processing), made with the version this run read and a FRESH idempotency key.
// Both stores make that write atomic against the contact's version (the Postgres store under
// `select ... for update`), so when two runs overlap exactly one claim succeeds and the other is
// refused `stale-version` before it sends anything. The key is fresh on purpose: a replayed key
// returns the ORIGINAL success, which would let two runs both believe they had claimed.
//
// LAST LOOK. Consent, death and the safety stop can change in the seconds after the claim, so the
// stop, the plan, the contact and the sending window are all read again immediately before the
// provider call (`reasonNotToSend`). Anything wrong sends nothing and records the truth: missed, or
// the contact's own cancellation -- never "sent".
//
// NO AUTOMATIC RE-SENDS. The contact lifecycle has no way back from `processing` to `scheduled`,
// and that is kept: once a send has been attempted, the outcome is recorded (sent, not sent, or
// "status unavailable" when the carrier's answer was ambiguous) and a person reviews anything that
// did not clearly succeed. A missed caring message is recoverable by a phone call; a duplicate one
// to a person after a suicide attempt is not something this service may risk.
//
// NO MADE-UP TEXT. Where the pathway holds no wording for a contact's message type (today the
// demo pathway has none for the first and closing messages), or the patient has no usable
// preferred name or mobile number, nothing is sent and the contact is recorded `missed`, which
// every screen shows as needing review.
//
// CARRIER RATE LIMITING. When the carrier answers "too many requests" (reason
// `carrier-rate-limited`, see ./transport/telstra.ts), the contact it refused is recorded missed
// like any other refusal -- nothing reached the patient and nothing is re-sent -- but the run then
// STOPS CLAIMING further contacts. Every other contact due now stays `scheduled` for the next run,
// still inside its own approved window (a window that closes meanwhile records it missed, never
// late). Carrying on would only have turned a throttle into a string of missed caring messages.
//
// HEARTBEAT. A run that completes -- including one that finds the service stopped or nothing due --
// records the instant it finished (`recordSenderHeartbeat`), so the readiness probe on any app
// instance can tell a running sender from a dead one. A run that THROWS records nothing: a sender
// failing on every run is not a working sender. A heartbeat the store refuses or fails to write is
// reported (`heartbeatRecorded: false`) and never stops the run.
//
// PRIVACY. The report this returns and everything it logs carry synthetic ids and reason codes
// only -- never a name, a phone number or message text.
import { randomUUID } from "node:crypto";

import { awstCalendarDay, type Clock } from "./clock";
import { actorId, idempotencyKey, type ContactId, type PathwayVersionId, type PlanId, type TeamId } from "./ids";
import { renderGovernedMessage } from "./message-copy";
import type { ProviderStatus } from "./model";
import type { Actor, SystemActor } from "./permissions";
import type { CaringContactRepository, PlanRecord, StoredContact, WriteContext } from "./repository";
import { calculateRetryDelayMs } from "./retry-queue";
import { STUCK_SENDING_AFTER_MINUTES } from "./schedule-view";
import { isWithinApprovedSendWindow } from "./schedule";
import { DEFAULT_CONTACT_RETRY_POLICY, type ContactRetryPolicy } from "./service-rules";
import { serviceStopBlocksDispatch } from "./service-state";
import type { PathwayVersion } from "./pathway-versions";
import { isDesignatedFictionalMobile, toAustralianMobileE164 } from "./transport/phone";
import { CARRIER_RATE_LIMITED_REASON } from "./transport/telstra";
import type { MessageTransport, TextMessageSendResult } from "./transport/types";

export const SENDER_ACTOR_ID = actorId("system-contact-sender");

/**
 * How long after its send time a contact may sit at "sent" with no delivery receipt before it is
 * recorded `statusUnavailable` for a person to check. Only applied with a real carrier; the
 * simulated transport answers at once.
 */
export const DELIVERY_RECEIPT_TIMEOUT_MS = 24 * 60 * 60 * 1000;

/**
 * The two identities the sender acts as, for one team.
 *
 * The WRITER is the existing system dispatcher role, which holds the four dispatch writes and
 * nothing else. The READER is needed because every read in this domain is granted to human roles
 * only (the grant tables are pinned never to overlap), so it carries the coordinator role's read
 * grants under a system id that names the sender. The sender only ever READS with it.
 */
export function senderActorsForTeam(teamId: TeamId): { reader: Actor; dispatcher: SystemActor } {
  return {
    reader: { id: SENDER_ACTOR_ID, teamId, roles: ["coordinator"] },
    dispatcher: { id: SENDER_ACTOR_ID, teamId, systemRole: "contactDispatcher" },
  };
}

export type SenderOutcomeKind =
  /** Carrier accepted it (and, when known, said what happened). */
  | "sent"
  /** Carrier's answer was ambiguous: recorded sent with status unavailable, for review. */
  | "sentStatusUnknown"
  /** Carrier definitely did not take it: recorded missed, for review. */
  | "notSentCarrierRefused"
  /** Nothing sent because nothing sendable could be produced: recorded missed, for review. */
  | "needsReview"
  /** The approved window closed before it could go: recorded missed. */
  | "missedWindowClosed"
  /** The patient asked to stop and nobody has followed that up: left scheduled, not claimed. */
  | "heldForOptOut"
  /** Claimed, then held at the last look (stop, pause, window): nothing sent, recorded missed. */
  | "stoppedBeforeSend"
  /** Claimed, then its plan ended (withdrawal, death) before the send: nothing sent, cancelled. */
  | "cancelledBeforeSend"
  /** Another run claimed it first, or the store refused the claim. Nothing sent by this run. */
  | "notClaimed"
  /** Sent, but the store refused to record it. Needs a person; never re-sent. */
  | "sentButNotRecorded"
  /** No delivery receipt within the timeout: recorded status unavailable. */
  | "receiptTimedOut"
  /** Still "being sent" after 15 minutes (a crash, a lost write): a person checks. Never re-sent. */
  | "outcomeNeedsChecking"
  /** An unexpected error; the contact is left as it was or as far as it got. */
  | "error";

export type SenderContactOutcome = {
  teamId: TeamId;
  planId: PlanId;
  contactId: ContactId;
  sequence: number;
  outcome: SenderOutcomeKind;
  /** A machine-readable reason code. Never patient text. */
  reason?: string;
};

export type SenderRunReport = {
  startedAt: string;
  transport: MessageTransport["kind"];
  serviceStopped: boolean;
  /** The carrier throttled a send, so this run stopped claiming contacts (see the file header). */
  carrierRateLimited: boolean;
  /** The carrier could not be signed in to, so this run claimed nothing more. */
  signInFailed: boolean;
  /** Whether this run's heartbeat was stored. False with no teams configured, or if the write failed. */
  heartbeatRecorded: boolean;
  outcomes: SenderContactOutcome[];
};

export type RunContactSenderInput = {
  store: CaringContactRepository;
  transport: MessageTransport;
  clock: Clock;
  teamIds: readonly TeamId[];
  /** The delivery-receipt address for one contact, or null for none. */
  deliveryReceiptUrlFor?: (reference: { teamId: TeamId; planId: PlanId; contactId: ContactId }) => string | null;
  retryPolicy?: ContactRetryPolicy;
};

function write(actor: SystemActor, step: string): WriteContext {
  return { actor, idempotencyKey: idempotencyKey(`sender-${step}-${randomUUID()}`) };
}

/**
 * Whether the contact's approved sending window has closed for good: its own AWST day has passed,
 * or it is that day and past the window's end. Never true for a contact whose day is still ahead.
 */
function windowClosed(stored: StoredContact, now: Date): boolean {
  const today = awstCalendarDay(now);
  if (today > stored.planned.calendarDay) return true;
  return today === stored.planned.calendarDay && now >= stored.planned.sendAt && !isWithinApprovedSendWindow(now);
}

export async function runContactSender(input: RunContactSenderInput): Promise<SenderRunReport> {
  const now = input.clock.now();
  const report: SenderRunReport = {
    startedAt: now.toISOString(),
    transport: input.transport.kind,
    serviceStopped: false,
    carrierRateLimited: false,
    signInFailed: false,
    heartbeatRecorded: false,
    outcomes: [],
  };
  // No teams configured means this sender works for nobody, so it records no heartbeat either --
  // in live mode that surfaces as a stalled sender rather than as a healthy one doing nothing.
  if (input.teamIds.length === 0) return report;

  await runSenderPasses(input, report, now);
  // A run that could not sign in sent nothing it should have: no heartbeat, so a lasting failure
  // raises the stalled-sender alert.
  if (report.signInFailed) return report;

  // Only reached when the run completed. The first configured team's dispatcher writes it: the
  // heartbeat is service-wide, and the store accepts it from the system dispatcher only.
  try {
    const recorded = await input.store.recordSenderHeartbeat(
      { at: input.clock.now() },
      { actor: senderActorsForTeam(input.teamIds[0]).dispatcher },
    );
    report.heartbeatRecorded = recorded.ok;
  } catch {
    report.heartbeatRecorded = false;
  }
  return report;
}

async function runSenderPasses(input: RunContactSenderInput, report: SenderRunReport, now: Date): Promise<void> {
  const policy = input.retryPolicy ?? DEFAULT_CONTACT_RETRY_POLICY;
  const dispatchDelayMs = calculateRetryDelayMs(0, policy.backoffMs) ?? 0;

  // The stop is service-wide and readable by any actor. Checked once up front so a stopped service
  // makes no writes at all; the store refuses a dispatch write during a stop as well.
  // First, and even while stopped: it only reads, and nobody else would say a send was interrupted.
  for (const teamId of input.teamIds) await reportStuckSends(input, report, teamId, now);

  const firstReader = senderActorsForTeam(input.teamIds[0]).reader;
  if (serviceStopBlocksDispatch(await input.store.getServiceState({ actor: firstReader }))) {
    report.serviceStopped = true;
    return;
  }

  // Signed in before any message is chosen. A failure still lets the passes below record closed
  // windows and missing receipts; it only stops claiming.
  await signIn(input, report);

  for (const teamId of input.teamIds) {
    const { reader, dispatcher } = senderActorsForTeam(teamId);
    const pathways = new Map<PathwayVersionId, PathwayVersion | null>();
    const plans = (await input.store.listPlans({ actor: reader })).filter((record) => record.plan.state === "active");

    for (const record of plans) {
      const note = (stored: StoredContact, outcome: SenderOutcomeKind, reason?: string) =>
        report.outcomes.push({
          teamId,
          planId: record.plan.id,
          contactId: stored.contact.id,
          sequence: stored.planned.sequence,
          outcome,
          ...(reason ? { reason } : {}),
        });

      try {
        if (input.transport.reachesRealPhones) {
          await timeOutMissingReceipts(input, record, dispatcher, reader, now, note);
        }

        const sendable = (await input.store.listSendableContacts(record.plan.id, { actor: reader })).sort(
          (a, b) => a.planned.sendAt.getTime() - b.planned.sendAt.getTime(),
        );
        for (const stored of sendable) {
          if (report.carrierRateLimited) break;
          if (now.getTime() < stored.planned.sendAt.getTime() + dispatchDelayMs) continue;
          try {
            // The clock is read again for every message: a run can outlast a sending window.
            await dispatchOne(input, record, stored, {
              reader,
              dispatcher,
              pathways,
              now: input.clock.now(),
              note,
              report,
            });
          } catch (error) {
            note(stored, "error", error instanceof Error ? error.name : "unknown-error");
          }
        }
      } catch (error) {
        report.outcomes.push({
          teamId,
          planId: record.plan.id,
          contactId: "" as ContactId,
          sequence: 0,
          outcome: "error",
          reason: error instanceof Error ? error.name : "unknown-error",
        });
      }
    }
  }
}

/** False when nothing may be claimed because the carrier cannot be signed in to. */
async function signIn(input: RunContactSenderInput, report: SenderRunReport): Promise<boolean> {
  if (report.signInFailed) return false;
  let result: { ok: true } | { ok: false; reason: string } | undefined;
  try {
    result = await input.transport.prepare?.();
  } catch {
    result = { ok: false, reason: "carrier-authentication-failed" };
  }
  if (result === undefined || result.ok) return true;
  report.signInFailed = true;
  if (result.reason === CARRIER_RATE_LIMITED_REASON) report.carrierRateLimited = true;
  return false;
}

type DispatchContext = {
  reader: Actor;
  dispatcher: SystemActor;
  pathways: Map<PathwayVersionId, PathwayVersion | null>;
  now: Date;
  note: (stored: StoredContact, outcome: SenderOutcomeKind, reason?: string) => void;
  report: SenderRunReport;
};

async function markMissed(
  input: RunContactSenderInput,
  record: PlanRecord,
  contactId: ContactId,
  expectedContactVersion: number,
  dispatcher: SystemActor,
) {
  return input.store.recordContactMissed(
    { planId: record.plan.id, contactId, expectedContactVersion },
    write(dispatcher, "missed"),
  );
}

async function dispatchOne(
  input: RunContactSenderInput,
  record: PlanRecord,
  stored: StoredContact,
  context: DispatchContext,
): Promise<void> {
  const { reader, dispatcher, pathways, now, note } = context;
  const planId = record.plan.id;
  const contactId = stored.contact.id;

  if (windowClosed(stored, now)) {
    const marked = await markMissed(input, record, contactId, stored.contact.version, dispatcher);
    note(
      stored,
      marked.ok ? "missedWindowClosed" : "notClaimed",
      marked.ok ? "outside-approved-send-window" : marked.reason,
    );
    return;
  }
  if (!isWithinApprovedSendWindow(now)) return;

  const needsReview = async (reason: string) => {
    const marked = await markMissed(input, record, contactId, stored.contact.version, dispatcher);
    note(stored, marked.ok ? "needsReview" : "notClaimed", marked.ok ? reason : marked.reason);
  };

  if (!pathways.has(record.pathwayVersionId)) {
    pathways.set(
      record.pathwayVersionId,
      await input.store.getPathwayVersion(record.pathwayVersionId, { actor: reader }),
    );
  }
  const pathway = pathways.get(record.pathwayVersionId) ?? null;
  if (!pathway) return needsReview("pathway-version-unavailable");

  const episode = await input.store.getEpisode(planId, { actor: reader });
  if (!episode) return needsReview("patient-record-unavailable");

  const to = toAustralianMobileE164(episode.patientMobileNumber);
  if (to === null) return needsReview("mobile-number-not-sendable");
  if (input.transport.reachesRealPhones && isDesignatedFictionalMobile(to)) {
    return needsReview("fictional-recipient");
  }

  const rendered = renderGovernedMessage({
    template: pathway.snapshot.messageTextByType[stored.planned.messageType],
    messageType: stored.planned.messageType,
    preferredName: episode.preferredName,
    planState: record.plan.state,
    contactState: stored.contact.state,
    patientMobileNumber: episode.patientMobileNumber,
    // Only a transport that cannot reach a real phone may accept the prototype's reserved
    // fictional contact numbers in the text. A real carrier never does.
    syntheticFictionalContactsAcknowledged: !input.transport.reachesRealPhones,
  });
  if (!rendered.ok) return needsReview(rendered.issue.code);

  // Again, so a token that expired during the run is renewed before the claim, not during the send.
  if (!(await signIn(input, context.report))) return;
  if (!isWithinApprovedSendWindow(input.clock.now())) return;

  if (await hasOpenOptOut(input, planId, reader)) {
    note(stored, "heldForOptOut", "opt-out-not-followed-up");
    return;
  }

  // THE CLAIM. Everything above only read; this is the first write, and only its winner sends.
  const claimed = await input.store.startContactDispatch(
    { planId, contactId, expectedContactVersion: stored.contact.version },
    write(dispatcher, "start"),
  );
  if (!claimed.ok) {
    note(stored, "notClaimed", claimed.reason);
    return;
  }

  const block = await reasonNotToSend(input, record, stored, reader);
  if (block !== null) {
    if (block.contactState === "cancelled") {
      note(stored, "cancelledBeforeSend", block.reason);
      return;
    }
    const marked = await markMissed(input, record, contactId, claimed.value.contact.version, dispatcher);
    note(stored, marked.ok ? "stoppedBeforeSend" : "error", marked.ok ? block.reason : marked.reason);
    return;
  }

  // A send that throws may have left the building: recorded as unknown, never left part-way.
  let result: TextMessageSendResult;
  try {
    result = await input.transport.send({
      to,
      body: rendered.text,
      reference: contactId,
      deliveryReceiptUrl: input.deliveryReceiptUrlFor?.({ teamId: record.plan.teamId, planId, contactId }) ?? null,
    });
  } catch {
    result = { outcome: "unknown", reason: "carrier-send-failed" };
  }

  if (result.outcome === "rejected") {
    if (result.reason === CARRIER_RATE_LIMITED_REASON) context.report.carrierRateLimited = true;
    const marked = await markMissed(input, record, contactId, claimed.value.contact.version, dispatcher);
    note(stored, marked.ok ? "notSentCarrierRefused" : "error", marked.ok ? result.reason : marked.reason);
    return;
  }

  const sent = await input.store.recordContactSent(
    { planId, contactId, expectedContactVersion: claimed.value.contact.version },
    write(dispatcher, "sent"),
  );
  if (!sent.ok) {
    note(stored, "sentButNotRecorded", sent.reason);
    return;
  }

  const status = result.outcome === "unknown" ? "statusUnavailable" : result.status;
  if (status === undefined) {
    note(stored, "sent");
    return;
  }
  const recorded = await input.store.recordContactProviderStatus(
    { planId, contactId, expectedContactVersion: sent.value.contact.version, status },
    write(dispatcher, "status"),
  );
  if (result.outcome === "unknown") note(stored, "sentStatusUnknown", result.reason);
  else note(stored, "sent", recorded.ok ? undefined : recorded.reason);
}

/**
 * A STOP pauses only a plan that is already running. One sent before the plan started, or to a
 * paused plan that is then resumed, holds the messages until a person marks it followed up.
 */
async function hasOpenOptOut(input: RunContactSenderInput, plan: PlanId, reader: Actor): Promise<boolean> {
  const open = await input.store.listOpenInboundReplies({ actor: reader });
  return open.some((reply) => reply.planId === plan && reply.kind === "optOutRequest");
}

/**
 * The last look before the provider call: why this claimed contact must not go, or null. The reads
 * are of what a person can change in the seconds after the claim. A read that fails is a reason not
 * to send: nothing has left, so "not sent" is the truth.
 */
async function reasonNotToSend(
  input: RunContactSenderInput,
  record: PlanRecord,
  stored: StoredContact,
  reader: Actor,
): Promise<{ reason: string; contactState?: StoredContact["contact"]["state"] } | null> {
  const planId = record.plan.id;
  try {
    const plan = await input.store.getPlan(planId, { actor: reader });
    const contacts = await input.store.listContacts(planId, { actor: reader });
    const contactState = contacts.find((entry) => entry.contact.id === stored.contact.id)?.contact.state;
    if (serviceStopBlocksDispatch(await input.store.getServiceState({ actor: reader }))) {
      return { reason: "service-stopped", contactState };
    }
    if (plan?.plan.state !== "active") return { reason: `plan-${plan?.plan.state ?? "unavailable"}`, contactState };
    if (await hasOpenOptOut(input, planId, reader)) return { reason: "opt-out-not-followed-up", contactState };
    if (contactState !== "processing") return { reason: `contact-${contactState ?? "unavailable"}`, contactState };
    const now = input.clock.now();
    if (windowClosed(stored, now) || !isWithinApprovedSendWindow(now)) {
      return { reason: "outside-approved-send-window", contactState };
    }
    return null;
  } catch {
    return { reason: "pre-send-check-failed" };
  }
}

async function reportStuckSends(
  input: RunContactSenderInput,
  report: SenderRunReport,
  teamId: TeamId,
  now: Date,
): Promise<void> {
  const { reader } = senderActorsForTeam(teamId);
  try {
    const startedBefore = new Date(now.getTime() - STUCK_SENDING_AFTER_MINUTES * 60_000);
    const dispatches = await input.store.listDispatches(
      { fromIso: new Date(0).toISOString(), toIso: startedBefore.toISOString() },
      { actor: reader },
    );
    const unreported = dispatches.filter((dispatch) => dispatch.reportedStatus === null);
    for (const planId of new Set(unreported.map((dispatch) => dispatch.planId))) {
      for (const stored of await input.store.listContacts(planId, { actor: reader })) {
        if (stored.contact.state !== "processing") continue;
        if (!unreported.some((dispatch) => dispatch.contactId === stored.contact.id)) continue;
        report.outcomes.push({
          teamId,
          planId,
          contactId: stored.contact.id,
          sequence: stored.planned.sequence,
          outcome: "outcomeNeedsChecking",
        });
      }
    }
  } catch (error) {
    // Never stops the run: the messages due now still have to go.
    report.outcomes.push({
      teamId,
      planId: "" as PlanId,
      contactId: "" as ContactId,
      sequence: 0,
      outcome: "error",
      reason: error instanceof Error ? error.name : "unknown-error",
    });
  }
}

async function timeOutMissingReceipts(
  input: RunContactSenderInput,
  record: PlanRecord,
  dispatcher: SystemActor,
  reader: Actor,
  now: Date,
  note: DispatchContext["note"],
): Promise<void> {
  const contacts = await input.store.listContacts(record.plan.id, { actor: reader });
  for (const stored of contacts) {
    if (stored.contact.state !== "sent") continue;
    if (now.getTime() - stored.planned.sendAt.getTime() < DELIVERY_RECEIPT_TIMEOUT_MS) continue;
    const recorded = await input.store.recordContactProviderStatus(
      {
        planId: record.plan.id,
        contactId: stored.contact.id,
        expectedContactVersion: stored.contact.version,
        status: "statusUnavailable",
      },
      write(dispatcher, "receipt-timeout"),
    );
    if (recorded.ok) note(stored, "receiptTimedOut", "no-delivery-receipt");
  }
}

export type DeliveryReceiptResult =
  "recorded" | "duplicate" | "interimStatusIgnored" | "alreadyFinal" | "notYetSent" | "unknownContact" | "refused";

/**
 * Records one carrier delivery receipt against the contact its (already verified) address names.
 *
 * Idempotent: the write's idempotency key is derived from the contact and the reported status, so
 * a carrier re-posting the same receipt replays the original answer and records nothing twice; a
 * receipt for a contact that already holds a final status records nothing at all. `notYetSent`
 * means the receipt beat the sender's own "sent" write -- the caller answers so the carrier retries.
 */
export async function recordDeliveryReceipt(input: {
  store: CaringContactRepository;
  teamId: TeamId;
  planId: PlanId;
  contactId: ContactId;
  /** Already mapped by `providerStatusFromCarrier`; null for an interim or unrecognised status. */
  status: ProviderStatus | null;
}): Promise<DeliveryReceiptResult> {
  if (input.status === null) return "interimStatusIgnored";
  const { reader, dispatcher } = senderActorsForTeam(input.teamId);
  const contacts = await input.store.listContacts(input.planId, { actor: reader });
  const stored = contacts.find((candidate) => candidate.contact.id === input.contactId);
  if (!stored) return "unknownContact";
  if (stored.contact.state === input.status) return "duplicate";
  if (stored.contact.state === "processing") return "notYetSent";
  if (stored.contact.state !== "sent") return "alreadyFinal";
  const recorded = await input.store.recordContactProviderStatus(
    {
      planId: input.planId,
      contactId: input.contactId,
      expectedContactVersion: stored.contact.version,
      status: input.status,
    },
    { actor: dispatcher, idempotencyKey: idempotencyKey(`receipt-${input.contactId}-${input.status}`) },
  );
  return recorded.ok ? "recorded" : "refused";
}
