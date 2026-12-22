// Sending safety: what happens when something changes in the seconds before a message goes, when
// the provider cannot be signed in to, or when a run is interrupted. Same harness as
// ./caring-contacts-sender.test.ts; nothing here can reach a phone.
import { describe, expect, it } from "vitest";

import { createDemoWorkspaceStore, DEMO_SEED_PATHWAY_VERSION_ID } from "@/lib/caring-contacts-server/demo-seed";
import { DEMO_TEAM_ID, demoActorForRole } from "@/lib/caring-contacts-server/session";
import { PLAN_ASSURANCE_VALUES } from "@/lib/caring-contacts/assurances";
import type { Clock } from "@/lib/caring-contacts/clock";
import {
  idempotencyKey,
  pathwayVersionId,
  patientId,
  planId,
  referralId,
  type PlanId,
} from "@/lib/caring-contacts/ids";
import type { CaringContactRepository, StoredContact } from "@/lib/caring-contacts/repository";
import { runContactSender } from "@/lib/caring-contacts/sender";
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
