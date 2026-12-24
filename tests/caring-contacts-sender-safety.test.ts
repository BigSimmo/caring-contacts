// Sending safety: what happens when something changes in the seconds before a message goes, when
// the provider cannot be signed in to, or when a run is interrupted. Same harness as
// ./caring-contacts-sender.test.ts; nothing here can reach a phone.
import { describe, expect, it } from "vitest";

import { createDemoWorkspaceStore, DEMO_SEED_PATHWAY_VERSION_ID } from "@/lib/caring-contacts-server/demo-seed";
import { DEMO_TEAM_ID, demoActorForRole } from "@/lib/caring-contacts-server/session";
import { PLAN_ASSURANCE_VALUES } from "@/lib/caring-contacts/assurances";
import type { Clock } from "@/lib/caring-contacts/clock";
import { inboundReplyActorsForTeam } from "@/lib/caring-contacts/inbound-replies";
import {
  idempotencyKey,
  pathwayVersionId,
  patientId,
  planId,
  referralId,
  type PlanId,
} from "@/lib/caring-contacts/ids";
import type { CaringContactRepository, StoredContact } from "@/lib/caring-contacts/repository";
import { contactNeedsReview } from "@/lib/caring-contacts/schedule-view";
import { runContactSender, senderActorsForTeam } from "@/lib/caring-contacts/sender";
import { createSimulatedTransport } from "@/lib/caring-contacts/transport/simulated";
import type { MessageTransport } from "@/lib/caring-contacts/transport/types";

const coordinator = demoActorForRole("coordinator");
// 08:00 AWST on a Monday. The added plans are discharged now, morning preference (10:00 AWST).
const START = new Date("2026-10-05T00:00:00Z");

type Harness = {
  store: CaringContactRepository;
  setNow: (instant: Date) => void;
  clock: Clock;
  plans: { kai: PlanId; tui: PlanId };
  contacts: (plan: PlanId) => Promise<StoredContact[]>;
};

let keyCounter = 0;
const key = (label: string) => idempotencyKey(`sender-test-${label}-${(keyCounter += 1)}`);

async function harness(): Promise<Harness> {
  let current = START;
  const clock: Clock = { now: () => new Date(current.getTime()) };
  const store = await createDemoWorkspaceStore(clock);
  const version = pathwayVersionId(DEMO_SEED_PATHWAY_VERSION_ID);

  async function addPlan(name: string, preferredName: string, mobile: string): Promise<PlanId> {
    const referral = referralId(`sender-test-referral-${name}`);
    const patient = patientId(`sender-test-patient-${name}`);
    const created = await store.createReferral(
      { referralId: referral, patientId: patient },
      { actor: coordinator, idempotencyKey: key("ref") },
    );
    if (!created.ok) throw new Error(created.reason);
    const accepted = await store.transitionReferral(
      { referralId: referral, action: { type: "accept", pathwayVersionId: version } },
      { actor: coordinator, idempotencyKey: key("accept") },
    );
    if (!accepted.ok) throw new Error(accepted.reason);
    const id = planId(`sender-test-plan-${name}`);
    const plan = await store.createPlan(
      {
        planId: id,
        referralId: referral,
        patientId: patient,
        pathwayVersionId: version,
        dischargeAt: START,
        sendingPreference: "morning",
        assurances: PLAN_ASSURANCE_VALUES,
        patientDetail: {
          patientName: `${preferredName} Testperson`,
          preferredName,
          patientMobileNumber: mobile,
          patientIdentifiers: [`SYN-SENDER-${name.toUpperCase()}`],
          culturalIdentity: "Not stated",
        },
      },
      { actor: coordinator, idempotencyKey: key("plan") },
    );
    if (!plan.ok) throw new Error(plan.reason);
    const active = await store.activatePlan(
      { planId: id, expectedVersion: plan.value.plan.version },
      { actor: coordinator, idempotencyKey: key("activate") },
    );
    if (!active.ok) throw new Error(active.reason);
    return id;
  }

  const kai = await addPlan("kai", "Kai", "0412 345 678");
  const tui = await addPlan("tui", "Tui", "+61 423 456 789");
  return {
    store,
    clock,
    setNow: (instant) => (current = instant),
    plans: { kai, tui },
    contacts: (plan) => store.listContacts(plan, { actor: coordinator }),
  };
}

async function contactByLabel(h: Harness, plan: PlanId, label: string): Promise<StoredContact> {
  const found = (await h.contacts(plan)).find((stored) => stored.planned.cadenceLabel === label);
  if (!found) throw new Error(`no ${label}`);
  return found;
}

const minutes = (n: number) => n * 60_000;

async function dueWeek1() {
  const h = await harness();
  const week1 = await contactByLabel(h, h.plans.kai, "Week 1");
  h.setNow(new Date(week1.planned.sendAt.getTime() + minutes(2)));
  return { h, week1 };
}

/** A store that lets `change` happen straight after Kai's contact is claimed, before the send. */
function changingAfterClaim(h: Harness, change: () => Promise<unknown>): CaringContactRepository {
  const store: CaringContactRepository = Object.create(h.store);
  store.startContactDispatch = async (input, context) => {
    const claimed = await h.store.startContactDispatch(input, context);
    if (input.planId === h.plans.kai && claimed.ok) await change();
    return claimed;
  };
  return store;
}

async function run(h: Harness, store: CaringContactRepository, transport: MessageTransport) {
  return runContactSender({ store, transport, clock: h.clock, teamIds: [DEMO_TEAM_ID] });
}

describe("flags re-checked immediately before the provider call", () => {
  async function planVersion(h: Harness) {
    return (await h.store.getPlan(h.plans.kai, { actor: coordinator }))!.plan.version;
  }

  const changes: [string, (h: Harness) => Promise<{ ok: boolean }>, string, string, string][] = [
    [
      "consent withdrawn",
      async (h) =>
        h.store.withdrawPlan(
          { planId: h.plans.kai, expectedVersion: await planVersion(h), origin: "patient" },
          { actor: coordinator, idempotencyKey: key("withdraw") },
        ),
      "cancelledBeforeSend",
      "plan-withdrawn",
      "cancelled",
    ],
    [
      "death recorded",
      async (h) =>
        h.store.recordHospitalStatusEvent(
          {
            planId: h.plans.kai,
            expectedVersion: await planVersion(h),
            event: { type: "death", recordedAt: h.clock.now() },
          },
          { actor: coordinator, idempotencyKey: key("death") },
        ),
      "cancelledBeforeSend",
      "plan-cancelled",
      "cancelled",
    ],
    [
      "plan paused",
      async (h) =>
        h.store.pausePlan(
          { planId: h.plans.kai, expectedVersion: await planVersion(h) },
          { actor: coordinator, idempotencyKey: key("pause") },
        ),
      "stoppedBeforeSend",
      "plan-paused",
      "missed",
    ],
    [
      "safety stop raised",
      async (h) =>
        h.store.stopService(
          { reason: "duplicate-send", note: "safety test" },
          { actor: coordinator, idempotencyKey: key("stop") },
        ),
      "stoppedBeforeSend",
      "service-stopped",
      "missed",
    ],
  ];

  it.each(changes)(
    "%s: nothing is sent and the outcome is not 'sent'",
    async (_name, change, outcome, reason, state) => {
      const { h, week1 } = await dueWeek1();
      const transport = createSimulatedTransport();
      const report = await run(
        h,
        changingAfterClaim(h, async () => expect((await change(h)).ok).toBe(true)),
        transport,
      );
      expect(transport.records.map((record) => record.reference)).not.toContain(week1.contact.id);
      const mine = report.outcomes.find((o) => o.contactId === week1.contact.id);
      expect(mine).toMatchObject({ outcome, reason });
      expect((await contactByLabel(h, h.plans.kai, "Week 1")).contact.state).toBe(state);
    },
  );

  it("records a message as sent when the safety stop arrives during the provider call", async () => {
    const { h, week1 } = await dueWeek1();
    const real = createSimulatedTransport();
    const transport: MessageTransport = {
      kind: "simulated",
      reachesRealPhones: false,
      async send(message) {
        if (message.reference === week1.contact.id) {
          await h.store.stopService(
            { reason: "duplicate-send", note: "safety test" },
            { actor: coordinator, idempotencyKey: key("stop") },
          );
        }
        return real.send(message);
      },
    };
    await run(h, h.store, transport);
    expect((await contactByLabel(h, h.plans.kai, "Week 1")).contact.state).toBe("delivered");
  });
});

describe("a contact left part-way through sending", () => {
  async function stranded() {
    const { h, week1 } = await dueWeek1();
    const claim = await h.store.startContactDispatch(
      { planId: h.plans.kai, contactId: week1.contact.id, expectedContactVersion: week1.contact.version },
      { actor: senderActorsForTeam(DEMO_TEAM_ID).dispatcher, idempotencyKey: key("claim") },
    );
    expect(claim.ok).toBe(true);
    return { h, week1, claimedAt: h.clock.now() };
  }

  it("is left alone for 15 minutes, then reported for checking and never re-sent", async () => {
    const { h, week1, claimedAt } = await stranded();
    const transport = createSimulatedTransport();
    const mine = (report: { outcomes: { contactId: string; outcome: string }[] }) =>
      report.outcomes.filter((o) => o.contactId === week1.contact.id).map((o) => o.outcome);

    h.setNow(new Date(claimedAt.getTime() + minutes(14)));
    expect(mine(await run(h, h.store, transport))).toEqual([]);
    h.setNow(new Date(claimedAt.getTime() + minutes(16)));
    expect(mine(await run(h, h.store, transport))).toEqual(["outcomeNeedsChecking"]);
    expect(transport.records.map((record) => record.reference)).not.toContain(week1.contact.id);
    expect((await contactByLabel(h, h.plans.kai, "Week 1")).contact.state).toBe("processing");
  });

  it("is on the screens' review list once 15 minutes past its send time", async () => {
    const { h, week1 } = await stranded();
    const stored = await contactByLabel(h, h.plans.kai, "Week 1");
    const at = (n: number) => new Date(week1.planned.sendAt.getTime() + minutes(n));
    expect(contactNeedsReview(stored, "active", at(14))).toBe(false);
    expect(contactNeedsReview(stored, "active", at(16))).toBe(true);
    expect(contactNeedsReview(stored, "cancelled", at(16))).toBe(true);
  });
});

describe("signing in and the sending window", () => {
  it("claims nothing when the provider cannot be signed in to, and records no heartbeat", async () => {
    const { h, week1 } = await dueWeek1();
    const sends: string[] = [];
    const report = await run(h, h.store, {
      kind: "simulated",
      reachesRealPhones: false,
      prepare: async () => ({ ok: false, reason: "carrier-authentication-failed" }),
      send: async (message) => {
        sends.push(message.reference);
        return { outcome: "rejected", reason: "carrier-authentication-failed" };
      },
    });
    expect(sends).toEqual([]);
    expect(report.signInFailed).toBe(true);
    expect(report.heartbeatRecorded).toBe(false);
    expect((await contactByLabel(h, h.plans.kai, "Week 1")).contact.state).toBe("scheduled");
    expect((await contactByLabel(h, h.plans.kai, "Week 1")).contact.version).toBe(week1.contact.version);
  });

  it("re-reads the clock for every message: nothing goes once the window has closed mid-run", async () => {
    const { h, week1 } = await dueWeek1();
    const simulated = createSimulatedTransport();
    await run(h, h.store, {
      kind: "simulated",
      reachesRealPhones: false,
      send: async (message) => {
        // The first send is slow: it is now that evening.
        h.setNow(new Date(week1.planned.sendAt.getTime() + minutes(12 * 60)));
        return simulated.send(message);
      },
    });
    const week1Ids: string[] = [week1.contact.id, (await contactByLabel(h, h.plans.tui, "Week 1")).contact.id];
    expect(simulated.records.filter((record) => week1Ids.includes(record.reference))).toHaveLength(1);
  });
});

describe("a STOP nobody has followed up", () => {
  // A STOP received before the plan was running pauses nothing, so only this hold stands between
  // the request and the next message.
  it("holds the plan's messages even after the plan is started or resumed", async () => {
    const { h, week1 } = await dueWeek1();
    const { recorder } = inboundReplyActorsForTeam(DEMO_TEAM_ID);
    const version = async () => (await h.store.getPlan(h.plans.kai, { actor: coordinator }))!.plan.version;
    const recorded = await h.store.recordInboundReply(
      { planId: h.plans.kai, replyId: "reply-safety-test-1", text: "STOP", kind: "optOutRequest" },
      { actor: recorder, idempotencyKey: key("stop-text") },
    );
    expect(recorded.ok).toBe(true);
    const resumed = await h.store.resumePlan(
      { planId: h.plans.kai, expectedVersion: await version() },
      { actor: coordinator, idempotencyKey: key("resume") },
    );
    expect(resumed.ok).toBe(true);

    const transport = createSimulatedTransport();
    const report = await run(h, h.store, transport);
    expect(transport.records.map((record) => record.reference)).not.toContain(week1.contact.id);
    expect(report.outcomes.find((o) => o.contactId === week1.contact.id)?.outcome).toBe("heldForOptOut");
    expect((await contactByLabel(h, h.plans.kai, "Week 1")).contact.state).toBe("scheduled");
  });
});

describe("a send that throws", () => {
  it("is recorded as status unavailable at once, not left part-way, and not re-sent", async () => {
    const { h, week1 } = await dueWeek1();
    const report = await run(h, h.store, {
      kind: "simulated",
      reachesRealPhones: false,
      send: async () => {
        throw new Error("socket hang up");
      },
    });
    expect(report.outcomes.find((o) => o.contactId === week1.contact.id)?.outcome).toBe("sentStatusUnknown");
    expect((await contactByLabel(h, h.plans.kai, "Week 1")).contact.state).toBe("statusUnavailable");
  });
});
