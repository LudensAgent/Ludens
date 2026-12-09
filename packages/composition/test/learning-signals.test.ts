import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  createFileLearningOpportunityStore,
  createInMemoryLearningOpportunityStore,
  createLearningSignalHub,
  matchesLearningDependencies,
  LearningHubError,
  type EvidenceRef,
  type LearningDetector,
  type LearningFacts,
  type LearningHubLimits,
  type LearningHubSnapshot,
  type LearningSignal,
  type LearningSignalHubOptions,
  type LearningSignalKind,
  type LearningSeverity,
} from "@ludensagent/composition/learning-signals";
import { createUntriedCandidateDetector } from "@ludensagent/composition/skill-lifecycle";

const START = Date.parse("2026-11-20T00:00:00.000Z");
const MINUTE = 60_000;

function signal(input: {
  key: string;
  at: number;
  kind?: LearningSignalKind;
  severity?: LearningSeverity;
  facts?: LearningFacts;
  evidenceRefs?: readonly EvidenceRef[];
}): LearningSignal {
  return {
    kind: input.kind ?? "recurring_failure",
    key: input.key,
    severity: input.severity ?? "notable",
    facts: input.facts ?? {},
    evidenceRefs: input.evidenceRefs ?? [],
    observedAt: new Date(input.at).toISOString(),
    source: "generic_detector",
  };
}

function emittingDetector(
  id: string,
  build: (data: unknown, at: number) => readonly LearningSignal[]
): LearningDetector {
  return {
    id,
    subscribes: ["session"],
    onFact(fact) {
      return build(fact.data, fact.at);
    },
  };
}

function fact(at: number, data: unknown): {
  source: "session";
  at: number;
  data: unknown;
} {
  return { source: "session", at, data };
}

function limits(overrides: Partial<LearningHubLimits> = {}): Partial<LearningHubLimits> {
  return {
    batchMax: 1,
    batchWindowMs: 0,
    ...overrides,
  };
}

function passiveBatchHub(options: LearningSignalHubOptions = {}) {
  let nextId = 0;
  const hub = createLearningSignalHub({
    clock: () => START,
    generateId: () => String(++nextId).padStart(3, "0"),
    ...options,
  });
  hub.registerDetector(emittingDetector("batch", data => data as readonly LearningSignal[]));
  return hub;
}

function successSequences(count: number, at = START) {
  return Array.from({ length: count }, (_, index) =>
    signal({ key: `workflow-${index}`, kind: "repeated_success_sequence", at })
  );
}

async function expectCode(
  action: () => Promise<unknown>,
  code: LearningHubError["code"]
): Promise<void> {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof LearningHubError);
    assert.equal(error.code, code);
    return true;
  });
}

describe("learning signal hub", () => {
  it("matches exact opportunity refs covered by dependencies or lineage", async () => {
    const ref = { namespace: "test", skillId: "observe", version: "1", contentHash: "sha256:" + "a".repeat(64) };
    const extra = { ...ref, skillId: "recover" };
    const hub = passiveBatchHub();
    for (const kind of ["recurring_failure", "repeated_success_sequence", "repeated_preemption"] as const) {
      const [opportunity] = await hub.observe("matching", fact(START, [
        { ...signal({ key: kind, kind, at: START }), relatedSkills: [ref] },
      ]));
      const scenarios = [
        { label: "dependency superset", dependencies: [ref, extra], lineage: undefined, expected: true },
        { label: "lineage only", dependencies: [], lineage: [ref], expected: true },
        { label: "different content", dependencies: [{ ...ref, contentHash: "sha256:other" }], lineage: [extra], expected: false },
        { label: "uncovered refs", dependencies: [], lineage: undefined, expected: false },
      ];
      for (const { label, dependencies, lineage, expected } of scenarios) {
        assert.equal(matchesLearningDependencies(opportunity!, dependencies, lineage), expected, `${kind}: ${label}`);
      }
      assert.equal(matchesLearningDependencies({ ...opportunity!, relatedSkills: [] }, [ref]), false);
      assert.equal(matchesLearningDependencies({ ...opportunity!, relatedSkills: [ref, extra] }, [ref], [extra]), true);
      assert.equal(matchesLearningDependencies({ ...opportunity!, relatedSkills: [ref, extra] }, [ref]), false);
      assert.equal(matchesLearningDependencies({ ...opportunity!, kind: "setback" }, [ref]), false);
    }
  });

  it("passively redelivers the same untried candidate after the stepped Run milestones", async () => {
    const hub = createLearningSignalHub({ clock: () => START });
    hub.registerDetector({ id: "untried-candidate", create: createUntriedCandidateDetector });
    const ref = { namespace: "test", skillId: "observe", version: "1", contentHash: "sha256:" + "a".repeat(64) };
    const session = "untried";
    await hub.observe(session, { source: "registry", at: START, data: {
      kind: "candidate", ref, candidateRevision: 1, createdAt: new Date(START).toISOString(),
      hasTrial: false, hasValidation: true, readyForTrial: true,
    } });
    const deliveries = [];
    for (let run = 1; run <= 103; run += 1) {
      const at = START + run * MINUTE;
      await hub.observe(session, fact(at, { kind: "run_finished", runId: `run-${run}` }));
      deliveries.push(...await hub.drainPassive(session, at));
    }
    assert.deepEqual(deliveries.map(({ delivery, opportunity }) => [
      delivery, opportunity.facts.runsSinceCandidate, opportunity.deliveryCount, opportunity.occurrencesSinceDelivery,
    ]), [["passive", 10, 1, 0], ["passive", 40, 2, 0], ["passive", 100, 3, 0]]);
    assert.equal(new Set(deliveries.map(({ opportunity }) => opportunity.opportunityId)).size, 1);
  });

  it("merges duplicate keys and caps evidence without losing the newest refs", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) => [
        signal({
          key: "repeat:one",
          at,
          facts: (data as LearningFacts) ?? {},
          evidenceRefs: [
            { type: "execution", executionId: `exec-${at}` },
          ],
        }),
      ])
    );

    await hub.observe(
      "session-a",
      fact(START, { first: 1 } satisfies LearningFacts)
    );
    await hub.observe(
      "session-a",
      fact(START + 1_000, { second: "two" } satisfies LearningFacts)
    );

    const opportunities = await hub.list("session-a");
    assert.equal(opportunities.length, 1);
    const opportunity = opportunities[0]!;
    assert.equal(opportunity.occurrences, 2);
    assert.deepEqual(opportunity.facts, { first: 1, second: "two" });
    assert.equal(opportunity.evidenceRefs.length, 2);
    assert.deepEqual(opportunity.evidenceRefs[0], {
      type: "execution",
      executionId: `exec-${START + 1_000}`,
    });
    assert.deepEqual(opportunity.evidenceRefs[1], {
      type: "execution",
      executionId: `exec-${START}`,
    });
    assert.equal(opportunity.firstSeenAt, new Date(START).toISOString());
    assert.equal(
      opportunity.lastSeenAt,
      new Date(START + 1_000).toISOString()
    );
  });

  it("delivers three passive opportunities only after the online batch window", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ batchMax: 4, batchWindowMs: 180_000 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) => [
        signal({ key: `key:${String(data)}`, at }),
      ])
    );

    for (const key of ["a", "b", "c"]) {
      await hub.observe("batch", fact(START, key));
    }
    assert.deepEqual(await hub.drainPassive("batch", START + 179_999), []);
    const delivered = await hub.drainPassive("batch", START + 180_000);
    assert.equal(delivered.length, 3);
    assert.ok(
      delivered.every((entry) => entry.delivery === "passive")
    );
  });

  it("delivers four passive opportunities immediately at the batch maximum", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ batchMax: 4, batchWindowMs: 180_000 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) => [
        signal({ key: `key:${String(data)}`, at }),
      ])
    );
    for (const key of ["a", "b", "c", "d"]) {
      await hub.observe("batch-max", fact(START, key));
    }
    const delivered = await hub.drainPassive("batch-max", START);
    assert.equal(delivered.length, 4);
  });

  it("keeps the oldest pending time when the same key repeats", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ batchMax: 4, batchWindowMs: 180_000 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "same", at }),
      ])
    );
    await hub.observe("pending", fact(START, null));
    await hub.observe("pending", fact(START + 100_000, null));
    assert.deepEqual(await hub.drainPassive("pending", START + 179_999), []);
    const delivered = await hub.drainPassive("pending", START + 180_000);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.opportunity.occurrences, 2);
  });

  it("applies the 20 minute cooldown and requires a new occurrence to redeliver", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) =>
        data === "skip"
          ? []
          : [
              signal({
                key: "cooldown",
                at,
                kind: "repeated_success_sequence",
              }),
            ]
      )
    );

    await hub.observe("cooldown", fact(START, "emit"));
    assert.equal((await hub.drainPassive("cooldown", START)).length, 1);

    await hub.observe("cooldown", fact(START + MINUTE, "emit"));
    assert.deepEqual(
      await hub.drainPassive("cooldown", START + 19 * MINUTE),
      []
    );
    assert.equal(
      (await hub.drainPassive("cooldown", START + 20 * MINUTE)).length,
      1
    );

    // Delivered again at 20 minutes; without a new occurrence it stays quiet.
    assert.deepEqual(
      await hub.drainPassive("cooldown", START + 40 * MINUTE),
      []
    );
    await hub.observe("cooldown", fact(START + 40 * MINUTE, "emit"));
    assert.equal(
      (await hub.drainPassive("cooldown", START + 60 * MINUTE)).length,
      1
    );
  });

  it("backs off recurring failures 10, 20 minutes and escalates the third delivery", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "recurring", at }),
      ])
    );

    await hub.observe("backoff", fact(START, null));
    const first = await hub.drainPassive("backoff", START);
    assert.equal(first[0]!.delivery, "passive");

    await hub.observe("backoff", fact(START + MINUTE, null));
    assert.deepEqual(
      await hub.drainPassive("backoff", START + 9 * MINUTE),
      []
    );
    const second = await hub.drainPassive("backoff", START + 10 * MINUTE);
    assert.equal(second[0]!.delivery, "passive");

    await hub.observe("backoff", fact(START + 11 * MINUTE, null));
    // The second delivery waits 20 minutes, not another 10.
    assert.deepEqual(
      await hub.drainWakeups("backoff", START + 20 * MINUTE),
      []
    );
    assert.deepEqual(
      await hub.drainPassive("backoff", START + 29 * MINUTE),
      []
    );
    // The third delivery is a deliberate wakeup, not a passive tail entry.
    assert.deepEqual(
      await hub.drainPassive("backoff", START + 30 * MINUTE),
      []
    );
    const third = await hub.drainWakeups("backoff", START + 30 * MINUTE);
    assert.equal(third.length, 1);
    assert.equal(third[0]!.delivery, "deliberate_wakeup");
    assert.equal(third[0]!.opportunity.deliveryCount, 3);
  });

  it("reserves hourly deliveries for learning after diagnostic bursts across restore", async () => {
    const store = createInMemoryLearningOpportunityStore();
    await store.save("budget", {
      version: 1, online: true, onlineMs: 0, deliveries: [0], opportunities: [], detectors: {},
    });
    const create = () => {
      const hub = createLearningSignalHub({ store, clock: () => START, limits: limits({ quotaPerHour: 6 }) });
      hub.registerDetector(emittingDetector("budget", (data, at) => [
        signal({ key: String(data), kind: String(data).split("/")[0] as LearningSignalKind, at }),
      ]));
      return hub;
    };
    let hub = create();
    for (const [key, expected] of [
      ["recurring_failure/1", 1], ["skill_underperforming/2", 1], ["recurring_failure/3", 0],
      ["skill_underperforming/4", 0], ["effect_reverted/5", 0], ["skill_thrash/6", 0],
      ["repeated_success_sequence/7", 1], ["setback/8", 1], ["agent_flagged/9", 1],
      ["untried_candidate/10", 0],
    ] as const) {
      await hub.observe("budget", fact(START, key));
      const delivered = await hub.drainPassive("budget", START);
      assert.deepEqual(delivered.map(entry => entry.opportunity.key), expected ? [key] : [], key);
      hub = create();
    }
  });

  it("charges skill thrash to the shared alarm budget and reserves slots for later success sequences", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ quotaPerHour: 5, batchMax: 6 }),
    });
    hub.registerDetector(emittingDetector("burst", data => data as LearningSignal[]));
    for (const [kind, observed, expected] of [
      ["skill_thrash", 6, 2],
      ["effect_reverted", 1, 0],
      ["repeated_success_sequence", 4, 3],
    ] as const) {
      const burst = Array.from({ length: observed }, (_, index) =>
        signal({ kind, key: `${kind}/${index}`, at: START })
      );
      await hub.observe("alarm-budget", fact(START, burst));
      const delivered = await hub.drainPassive("alarm-budget", START);
      assert.deepEqual(delivered.map(entry => entry.opportunity.kind), Array(expected).fill(kind), kind);
    }
  });

  it("caps passive deliveries per online hour but exempts severe opportunities", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ quotaPerHour: 2, batchMax: 2 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) => {
        if (typeof data === "object" && data !== null) {
          return data as LearningSignal[];
        }
        return [signal({ key: `quota:${String(data)}`, kind: "setback", at })];
      })
    );

    for (const key of ["a", "b", "c"]) {
      await hub.observe("quota", fact(START, key));
    }
    assert.equal((await hub.drainPassive("quota", START)).length, 2);
    assert.equal(
      (await hub.list("quota", { status: "open" })).length,
      1
    );
    await hub.observe(
      "quota",
      fact(START + 1, [
        signal({ key: "severe", at: START + 1, severity: "severe" }),
      ])
    );
    const wakeups = await hub.drainWakeups("quota", START + 1);
    assert.equal(wakeups.length, 1);
    assert.equal(wakeups[0]!.delivery, "deliberate_wakeup");
    assert.equal(
      (await hub.drainPassive("quota", START + 3_600_000)).length,
      1
    );
  });

  it("applies the 2 minute severe cooldown to the same key", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "severe-key", at, severity: "severe" }),
      ])
    );
    await hub.observe("severe", fact(START, null));
    assert.equal((await hub.drainWakeups("severe", START)).length, 1);

    await hub.observe("severe", fact(START + MINUTE, null));
    assert.deepEqual(await hub.drainWakeups("severe", START + MINUTE), []);
    assert.equal(
      (await hub.drainWakeups("severe", START + 2 * MINUTE)).length,
      1
    );
  });

  it("does not count paused or offline time toward batching or cooldowns", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ batchMax: 4, batchWindowMs: 180_000 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "paused-window", at }),
      ])
    );
    await hub.observe("paused", fact(START, null));
    await hub.setOnline("paused", false, START + 1_000);
    await hub.setOnline("paused", true, START + 3_600_000);

    // Only one second of online time elapsed since the first occurrence.
    assert.deepEqual(
      await hub.drainPassive("paused", START + 3_600_000),
      []
    );
    assert.equal(
      (await hub.drainPassive("paused", START + 3_600_000 + 180_000))
        .length,
      1
    );

    // The 20 minute cooldown also excludes the paused hour.
    await hub.setOnline("paused", false, START + 3_600_000 + 180_001);
    await hub.setOnline("paused", true, START + 7_200_000);
    await hub.observe("paused", fact(START + 7_200_000, null));
    assert.deepEqual(
      await hub.drainPassive("paused", START + 7_200_000),
      []
    );
    assert.equal(
      (await hub.drainPassive("paused", START + 8_400_000)).length,
      1
    );
  });

  it("restores opportunities, quota, online time and detector state", async () => {
    const store = createInMemoryLearningOpportunityStore();
    const counter = { value: 0 };
    const detector: LearningDetector = {
      id: "stateful",
      subscribes: ["session"],
      onFact(fact) {
        counter.value += 1;
        return [
          signal({
            key: "restore",
            at: fact.at,
            facts: { count: counter.value },
          }),
        ];
      },
      snapshot() {
        return { value: counter.value };
      },
      restore(value) {
        counter.value = (value as { value: number }).value;
      },
    };

    const first = createLearningSignalHub({
      clock: () => START,
      store,
      limits: limits(),
    });
    first.registerDetector({ id: "stateful", create: () => detector });
    await first.observe("restored", fact(START, null));
    await first.observe("restored", fact(START + 1_000, null));

    const secondCounter = { value: 0 };
    const second = createLearningSignalHub({
      clock: () => START + 10_000,
      store,
      limits: limits(),
    });
    second.registerDetector({
      id: "stateful",
      create: () => ({
        ...detector,
        onFact(fact) {
          secondCounter.value += 1;
          return [
            signal({
              key: "restore",
              at: fact.at,
              facts: { count: secondCounter.value },
            }),
          ];
        },
        restore(value) {
          secondCounter.value = (value as { value: number }).value;
        },
        snapshot() {
          return { value: secondCounter.value };
        },
      }),
    });

    const restored = await second.list("restored");
    assert.equal(restored.length, 1);
    assert.equal(restored[0]!.occurrences, 2);
    await second.observe("restored", fact(START + 20_000, null));
    assert.equal(secondCounter.value, 3);
    assert.deepEqual(
      (await second.list("restored"))[0]!.facts,
      { count: 3 }
    );
  });

  it("snoozes, dismisses with cooldown, marks addressed and flags", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "agent-actions", at }),
      ])
    );
    await hub.observe("actions", fact(START, null));
    const [created] = await hub.list("actions");
    assert.ok(created !== undefined);

    await hub.snooze("actions", created.opportunityId, START + 5 * MINUTE);
    assert.deepEqual(
      await hub.drainPassive("actions", START + 4 * MINUTE),
      []
    );
    assert.equal(
      (await hub.drainPassive("actions", START + 5 * MINUTE)).length,
      1
    );

    const [delivered] = await hub.list("actions");
    await hub.dismiss("actions", delivered!.opportunityId, "not useful");
    await hub.observe("actions", fact(START + 6 * MINUTE, null));
    assert.deepEqual(
      await hub.drainPassive("actions", START + 24 * MINUTE),
      []
    );
    await hub.observe("actions", fact(START + 26 * MINUTE, null));
    assert.equal(
      (await hub.drainPassive("actions", START + 26 * MINUTE)).length,
      1
    );

    const [current] = await hub.list("actions");
    const addressed = await hub.markAddressed(
      "actions",
      current!.opportunityId,
      { type: "memory_record", recordId: "lesson-1" }
    );
    assert.equal(addressed.status, "addressed");
    assert.deepEqual(
      await hub.drainPassive("actions", START + 100 * MINUTE),
      []
    );

    const flagged = await hub.flag("actions", {
      note: "check the failure boundary",
      evidenceRefs: [{ type: "event", eventId: "event-1" }],
      remindAt: START + 200 * MINUTE,
    });
    assert.equal(flagged.kind, "agent_flagged");
    assert.equal(flagged.status, "snoozed");
    assert.deepEqual(flagged.facts, { note: "check the failure boundary" });
  });

  it("rejects invalid signals, unknown opportunities and future snoozes", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ factKeysMax: 2 }),
    });
    hub.registerDetector({
      id: "invalid",
      subscribes: ["session"],
      onFact(fact) {
        return [
          signal({
            key: "invalid",
            at: fact.at,
            facts: { a: 1, b: 2, c: 3 },
          }),
        ];
      },
    });
    await expectCode(
      () => hub.observe("invalid", fact(START, null)),
      "invalid_input"
    );

    assert.equal(await hub.get("invalid", "missing"), null);
    await expectCode(
      () => hub.snooze("invalid", "missing", START + 1),
      "not_found"
    );

    const hubTwo = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hubTwo.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "valid", at }),
      ])
    );
    await hubTwo.observe("valid", fact(START, null));
    const [created] = await hubTwo.list("valid");
    await expectCode(
      () => hubTwo.snooze("valid", created!.opportunityId, START),
      "invalid_input"
    );
    await expectCode(
      () => hubTwo.dismiss("valid", created!.opportunityId, ""),
      "invalid_input"
    );
  });

  it("isolates a throwing detector and reports it", async () => {
    const errors: string[] = [];
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
      onDetectorError: (id, error) => {
        errors.push(`${id}:${(error as Error).message}`);
      },
    });
    hub.registerDetector({
      id: "throws",
      subscribes: ["session"],
      onFact() {
        throw new Error("detector failed");
      },
    });
    hub.registerDetector(
      emittingDetector("works", (_data, at) => [
        signal({ key: "works", at }),
      ])
    );
    await hub.observe("errors", fact(START, null));
    assert.deepEqual(errors, ["throws:detector failed"]);
    assert.equal((await hub.list("errors")).length, 1);
  });

  it("validates signals at the public boundary", async () => {
    const base = signal({ key: "ok", at: START });
    const cases: { name: string; value: unknown }[] = [
      { name: "unknown kind", value: { ...base, kind: "unknown" } },
      { name: "empty key", value: { ...base, key: "" } },
      { name: "unknown severity", value: { ...base, severity: "critical" } },
      { name: "unknown source", value: { ...base, source: "elsewhere" } },
      { name: "facts not an object", value: { ...base, facts: [] } },
      { name: "empty fact key", value: { ...base, facts: { "": 1 } } },
      {
        name: "long fact key",
        value: { ...base, facts: { ["x".repeat(65)]: 1 } },
      },
      {
        name: "long fact string",
        value: { ...base, facts: { a: "x".repeat(201) } },
      },
      { name: "non-finite fact", value: { ...base, facts: { a: Infinity } } },
      { name: "null fact", value: { ...base, facts: { a: null } } },
      {
        name: "evidence not an array",
        value: { ...base, evidenceRefs: {} },
      },
      {
        name: "unknown evidence type",
        value: { ...base, evidenceRefs: [{ type: "other" }] },
      },
      {
        name: "execution ref missing id",
        value: { ...base, evidenceRefs: [{ type: "execution" }] },
      },
      {
        name: "event ref missing id",
        value: { ...base, evidenceRefs: [{ type: "event" }] },
      },
      {
        name: "world ref missing revision",
        value: { ...base, evidenceRefs: [{ type: "world_revision" }] },
      },
      {
        name: "registry ref missing mutation",
        value: { ...base, evidenceRefs: [{ type: "registry_mutation" }] },
      },
      {
        name: "memory ref missing record",
        value: { ...base, evidenceRefs: [{ type: "memory_record" }] },
      },
      { name: "invalid observedAt", value: { ...base, observedAt: "nope" } },
      {
        name: "invalid related skill",
        value: { ...base, relatedSkills: [{ namespace: "n" }] },
      },
      {
        name: "too many evidence refs",
        value: {
          ...base,
          evidenceRefs: Array.from({ length: 11 }, (_, index) => ({
            type: "event",
            eventId: `event-${index}`,
          })),
        },
      },
      {
        name: "too many related skills",
        value: {
          ...base,
          relatedSkills: Array.from({ length: 4 }, (_, index) => ({
            namespace: "n",
            skillId: `s${index}`,
            version: "1",
            contentHash: `h${index}`,
          })),
        },
      },
    ];

    for (const entry of cases) {
      const hub = createLearningSignalHub({
        clock: () => START,
        limits: limits(),
      });
      hub.registerDetector({
        id: "boundary",
        subscribes: ["session"],
        onFact() {
          return [entry.value as LearningSignal];
        },
      });
      await expectCode(
        () => hub.observe("validation", fact(START, null)),
        "invalid_input"
      );
    }
  });

  it("validates options, detectors, filters and agent actions", async () => {
    assert.throws(
      () => createLearningSignalHub({ clock: 1 as never }),
      LearningHubError
    );
    assert.throws(
      () => createLearningSignalHub({ generateId: 1 as never }),
      LearningHubError
    );
    assert.throws(
      () => createLearningSignalHub({ onDetectorError: 1 as never }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          limits: { batchMax: -1 },
        }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          limits: { recurringBackoffMs: [] },
        }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          limits: { keyCooldownMs: 0.5 },
        }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          limits: { batchMax: 1.5 },
        }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          limits: { recurringBackoffMs: [60_000.5] },
        }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          limits: { maxOpportunities: 0 },
        }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          limits: { unknownLimit: 1 } as never,
        }),
      LearningHubError
    );
    assert.throws(
      () => createLearningSignalHub({ skillUsage: 1 as never }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          youngSkillUsageThreshold: -1,
        }),
      LearningHubError
    );
    assert.throws(
      () =>
        createFileLearningOpportunityStore({ dataDir: "" }),
      LearningHubError
    );

    const hub = createLearningSignalHub({ clock: () => START, limits: limits() });
    for (const detector of [
      null,
      { id: "", subscribes: [], onFact() { return []; } },
      { id: "no-fact", subscribes: [] },
      { id: "no-subscribes", onFact() { return []; } },
    ]) {
      assert.throws(
        () => hub.registerDetector(detector as never),
        LearningHubError
      );
    }
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [signal({ key: "k", at })])
    );
    assert.throws(
      () =>
        hub.registerDetector(
          emittingDetector("echo", () => [])
        ),
      LearningHubError
    );

    await expectCode(
      () =>
        hub.observe(
          "invalid-source",
          { source: "elsewhere", at: START, data: null } as never
        ),
      "invalid_input"
    );
    await expectCode(
      () => hub.list("validation", { status: "unknown" as never }),
      "invalid_input"
    );
    await expectCode(
      () => hub.list("validation", { limit: 0 }),
      "invalid_input"
    );

    await hub.observe("actions", fact(START, null));
    const [created] = await hub.list("actions");
    await expectCode(
      () => hub.dismiss("actions", created!.opportunityId, ""),
      "invalid_input"
    );
    await expectCode(
      () => hub.markAddressed("actions", created!.opportunityId, {} as never),
      "invalid_input"
    );
    await expectCode(
      () =>
        hub.markAddressed(
          "actions",
          "missing",
          { type: "event", eventId: "e" }
        ),
      "not_found"
    );
    await expectCode(
      () =>
        hub.flag("actions", {
          note: "",
          evidenceRefs: [{ type: "event", eventId: "e" }],
        }),
      "invalid_input"
    );
    await expectCode(
      () =>
        hub.flag("actions", {
          note: "x".repeat(201),
          evidenceRefs: [{ type: "event", eventId: "e" }],
        }),
      "invalid_input"
    );
    await expectCode(
      () => hub.flag("actions", { note: "n", evidenceRefs: {} as never }),
      "invalid_input"
    );
    await expectCode(
      () => hub.flag("actions", { note: "n", evidenceRefs: [] }),
      "invalid_input"
    );
    await expectCode(
      () =>
        hub.flag("actions", {
          note: "n",
          evidenceRefs: [{ type: "event", eventId: "e" }],
          remindAt: -1,
        }),
      "invalid_input"
    );
  });

  it("fails closed on every corrupt snapshot shape", async () => {
    const captures: unknown[] = [];
    const store = {
      async load(): Promise<LearningHubSnapshot | null> {
        return captures.length === 0
          ? null
          : (captures[captures.length - 1] as LearningHubSnapshot);
      },
      async save(_sessionKey: string, snapshot: unknown) {
        captures.push(snapshot);
      },
    };
    const hub = createLearningSignalHub({
      clock: () => START,
      store: store as never,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "snapshot", at }),
      ])
    );
    await hub.observe("snapshot", fact(START, null));
    const saved = structuredClone(captures[0]) as {
      version: number;
      online: boolean;
      onlineMs: number;
      lastWallAt: number;
      opportunities: Record<string, unknown>[];
      detectors: Record<string, unknown>;
      deliveries: unknown[];
    };

    const variants: { name: string; value: unknown }[] = [
      { name: "not an object", value: "x" },
      { name: "wrong version", value: { ...saved, version: 2 } },
      { name: "missing opportunities", value: { ...saved, opportunities: null } },
      { name: "missing deliveries", value: { ...saved, deliveries: null } },
      { name: "missing detectors", value: { ...saved, detectors: null } },
      { name: "negative online", value: { ...saved, onlineMs: -1 } },
      { name: "negative delivery", value: { ...saved, deliveries: [-1] } },
      {
        name: "opportunity not an object",
        value: { ...saved, opportunities: ["x"] },
      },
      {
        name: "bad status",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], status: "unknown" }],
        },
      },
      {
        name: "bad kind",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], kind: "unknown" }],
        },
      },
      {
        name: "bad severity",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], severity: "bad" }],
        },
      },
      {
        name: "empty opportunity id",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], opportunityId: "" }],
        },
      },
      {
        name: "evidence not array",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], evidenceRefs: {} }],
        },
      },
      {
        name: "related skills not array",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], relatedSkills: {} }],
        },
      },
      {
        name: "invalid facts",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], facts: [] }],
        },
      },
      {
        name: "invalid first seen",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], firstSeenAt: "x" }],
        },
      },
      {
        name: "negative occurrences",
        value: {
          ...saved,
          opportunities: [{ ...saved.opportunities[0], occurrences: -1 }],
        },
      },
      {
        name: "invalid cooldown",
        value: {
          ...saved,
          opportunities: [
            { ...saved.opportunities[0], cooldownUntilOnlineMs: -1 },
          ],
        },
      },
      {
        name: "invalid snooze",
        value: {
          ...saved,
          opportunities: [
            { ...saved.opportunities[0], snoozedUntil: "x" },
          ],
        },
      },
    ];

    for (const variant of variants) {
      captures.push(variant.value);
      const loaded = createLearningSignalHub({
        clock: () => START,
        store: store as never,
        limits: limits(),
      });
      await assert.rejects(
        () => loaded.list("snapshot"),
        (error: unknown) => {
          assert.ok(
            error instanceof LearningHubError,
            `${variant.name}: ${String(error)}`
          );
          assert.equal(error.code, "corrupt", variant.name);
          return true;
        }
      );
      captures.pop();
    }
  });

  it("dedupes evidence and related Skills and keeps boolean facts", async () => {
    let counter = 0;
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
      generateId: (prefix) => `${prefix}-${++counter}`,
    });
    const ref = {
      namespace: "n",
      skillId: "s",
      version: "1",
      contentHash: "h",
    };
    const variant = { ...ref, skillId: "other" };
    hub.registerDetector({
      id: "dedupe",
      subscribes: ["session"],
      onFact(fact) {
        return [
          {
            ...signal({
              key: "dedupe",
              at: fact.at,
              facts: { flag: true, count: 1, name: "x" },
              evidenceRefs: [
                { type: "event", eventId: "same" },
                { type: "event", eventId: "same" },
              ],
            }),
            relatedSkills: [ref, ref, variant],
          },
        ];
      },
    });
    await hub.observe("dedupe", fact(START, null));
    await hub.observe("dedupe", fact(START + 1_000, null));
    const [opportunity] = await hub.list("dedupe");
    assert.ok(opportunity !== undefined);
    assert.equal(opportunity.opportunityId, "opp-1");
    assert.deepEqual(opportunity.facts, { flag: true, count: 1, name: "x" });
    assert.equal(opportunity.evidenceRefs.length, 1);
    assert.deepEqual(opportunity.relatedSkills, [ref, variant]);
  });

  it("validates the remaining option and fact branches", async () => {
    assert.throws(
      () => createLearningSignalHub({ limits: { batchMax: "x" as never } }),
      LearningHubError
    );
    assert.throws(
      () =>
        createLearningSignalHub({
          limits: {
            recurringBackoffMs: [0],
          },
        }),
      LearningHubError
    );
    assert.throws(
      () => createLearningSignalHub(null as never),
      LearningHubError
    );

    const cases: { name: string; value: LearningSignal }[] = [
      {
        name: "evidence entry not an object",
        value: {
          ...signal({ key: "k", at: START }),
          evidenceRefs: [null as never],
        },
      },
      {
        name: "related Skill not an object",
        value: {
          ...signal({ key: "k", at: START }),
          relatedSkills: [null as never],
        },
      },
      {
        name: "observedAt not a string",
        value: {
          ...signal({ key: "k", at: START }),
          observedAt: 1 as never,
        },
      },
      {
        name: "related Skill fields differ",
        value: {
          ...signal({ key: "k", at: START }),
          relatedSkills: [
            {
              namespace: "same",
              skillId: "a",
              version: "1",
              contentHash: "h",
            },
            {
              namespace: "same",
              skillId: "b",
              version: "1",
              contentHash: "h",
            },
          ],
        },
      },
    ];
    for (const entry of cases) {
      const hub = createLearningSignalHub({ clock: () => START, limits: limits() });
      hub.registerDetector({
        id: "branch",
        subscribes: ["session"],
        onFact() {
          return [entry.value];
        },
      });
      if (entry.name === "related Skill fields differ") {
        // Valid input that exercises both sides of the identity comparison.
        await hub.observe("branch", fact(START, null));
        assert.equal((await hub.list("branch")).length, 1);
      } else {
        await expectCode(
          () => hub.observe("branch", fact(START, null)),
          "invalid_input"
        );
      }
    }

    const hub = createLearningSignalHub({ clock: () => START, limits: limits() });
    await expectCode(
      () => hub.flag("actions", null as never),
      "invalid_input"
    );
    await expectCode(
      () =>
        hub.flag("actions", {
          note: 1 as never,
          evidenceRefs: [],
        }),
      "invalid_input"
    );
  });

  it("ticks detectors and isolates tick failures", async () => {
    const errors: string[] = [];
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
      onDetectorError: (id) => {
        errors.push(id);
      },
    });
    hub.registerDetector({
      id: "ticking",
      subscribes: ["session"],
      onFact() {
        return [];
      },
      tick(context) {
        return [signal({ key: "ticked", at: context.wallAt })];
      },
    });
    hub.registerDetector({
      id: "bad-tick",
      subscribes: ["session"],
      onFact() {
        return [];
      },
      tick() {
        throw new Error("tick failed");
      },
    });
    hub.registerDetector({
      id: "no-subscribe",
      subscribes: ["registry"],
      onFact() {
        return [];
      },
    });
    hub.registerDetector({
      id: "no-tick",
      subscribes: ["session"],
      onFact() {
        return [];
      },
    });
    hub.registerDetector({
      id: "stateful-tick",
      create() {
        let count = 0;
        return {
          id: "stateful-tick",
          subscribes: ["session"],
          onFact() {
            return [];
          },
          tick() {
            count += 1;
            return [];
          },
          snapshot() {
            return { count };
          },
          restore() {
            return undefined;
          },
        };
      },
    });
    await hub.observe("tick", fact(START, null));
    await hub.tick("tick");
    assert.deepEqual(errors, ["bad-tick"]);
    assert.equal((await hub.list("tick")).length, 1);
  });

  it("keeps delivered and dismissed keys cooling and delivers them after cooldown", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ batchMax: 2 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) => [
        signal({ key: String(data), at }),
      ])
    );
    await hub.observe("cooling", fact(START, "delivered-key"));
    await hub.observe("cooling", fact(START, "dismissed-key"));
    assert.equal((await hub.drainPassive("cooling", START)).length, 2);

    const [delivered, dismissed] = await hub.list("cooling");
    assert.ok(delivered !== undefined && dismissed !== undefined);
    const dismissedRecord = await hub.dismiss(
      "cooling",
      dismissed.opportunityId,
      "enough"
    );
    assert.equal(dismissedRecord.dismissedReason, "enough");

    await hub.observe("cooling", fact(START + MINUTE, "delivered-key"));
    await hub.observe("cooling", fact(START + MINUTE, "dismissed-key"));
    assert.equal(
      (await hub.list("cooling")).find(
        (entry) => entry.opportunityId === delivered.opportunityId
      )!.status,
      "delivered"
    );
    assert.deepEqual(
      await hub.drainPassive("cooling", START + 2 * MINUTE),
      []
    );
    assert.equal(
      (await hub.drainPassive("cooling", START + 20 * MINUTE)).length,
      2
    );
  });

  it("caps merged evidence and related Skills at their limits", async () => {
    let step = 0;
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector({
      id: "caps",
      subscribes: ["session"],
      onFact(fact) {
        step += 1;
        const skill = (index: number) => ({
          namespace: "n",
          skillId: `s${index}`,
          version: "1",
          contentHash: "h",
        });
        const batch = step === 1 ? 10 : 2;
        const skills = step === 1 ? [skill(0), skill(1), skill(2)] : [skill(3), skill(4)];
        return [
          {
            ...signal({
              key: "caps",
              at: fact.at,
              evidenceRefs: Array.from({ length: batch }, (_, index) => ({
                type: "event",
                eventId: `e${step}-${index}`,
              })),
            }),
            relatedSkills: skills,
          },
        ];
      },
    });
    await hub.observe("caps", fact(START, null));
    await hub.observe("caps", fact(START + 1_000, null));
    const [opportunity] = await hub.list("caps");
    assert.equal(opportunity!.evidenceRefs.length, 10);
    assert.equal(opportunity!.relatedSkills.length, 3);
  });

  it("rejects a signal that is not an object and tolerates detector errors without a reporter", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector({
      id: "not-an-object",
      subscribes: ["session"],
      onFact() {
        return [null as never];
      },
    });
    await expectCode(
      () => hub.observe("not-object", fact(START, null)),
      "invalid_input"
    );

    const silent = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    silent.registerDetector({
      id: "throws-on-fact",
      subscribes: ["session"],
      onFact() {
        throw new Error("fact failed");
      },
      tick() {
        throw new Error("tick failed");
      },
    });
    await silent.observe("silent", fact(START, null));
    await silent.tick("silent");
    assert.deepEqual(await silent.list("silent"), []);
  });

  it("fails closed on a valid JSON snapshot with an invalid shape", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-learning-shape-"));
    try {
      const store = createFileLearningOpportunityStore({ dataDir });
      const sessionDir = join(dataDir, "sessions", "shape");
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        join(sessionDir, "learning-opportunities.json"),
        JSON.stringify({ version: 2 }),
        "utf8"
      );
      const hub = createLearningSignalHub({
        clock: () => START,
        store,
        limits: limits(),
      });
      await expectCode(() => hub.list("shape"), "corrupt");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rethrows a filesystem error that is not malformed JSON", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-learning-io-"));
    try {
      const sessionDir = join(dataDir, "sessions", "io");
      await mkdir(join(sessionDir, "learning-opportunities.json"), {
        recursive: true,
      });
      const hub = createLearningSignalHub({
        clock: () => START,
        store: createFileLearningOpportunityStore({ dataDir }),
        limits: limits(),
      });
      await assert.rejects(() => hub.list("io"), /EISDIR|EACCES|EPERM/);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rethrows a non-hub error from an injected store", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      store: {
        async load() {
          return {
            version: 1,
            online: true,
            onlineMs: 0,
            lastWallAt: 0,
            opportunities: [],
            detectors: {},
            get deliveries(): unknown[] {
              throw new Error("boom");
            },
          } as never;
        },
        async save() {
          return undefined;
        },
      },
      limits: limits(),
    });
    await assert.rejects(() => hub.list("throwing-store"), /boom/);
  });

  it("parses persisted evidence and related Skills and sorts listings", async () => {
    const store = createInMemoryLearningOpportunityStore();
    let index = 0;
    const create = () => {
      const hub = createLearningSignalHub({
        clock: () => START,
        store,
        limits: limits(),
      });
      hub.registerDetector({
        id: "persist",
        subscribes: ["session"],
        onFact(fact) {
          index += 1;
          return [
            {
              ...signal({
                key: `persist-${String(fact.data)}`,
                at: fact.at,
                evidenceRefs: [{ type: "event", eventId: `event-${index}` }],
              }),
              relatedSkills: [
                {
                  namespace: "n",
                  skillId: `s${index}`,
                  version: "1",
                  contentHash: "h",
                },
              ],
            },
          ];
        },
      });
      return hub;
    };
    const first = create();
    await first.observe("persist", fact(START, "a"));
    await first.observe("persist", fact(START + 1_000, "b"));
    const [toDismiss] = await first.list("persist");
    await first.dismiss("persist", toDismiss!.opportunityId, "no follow-up");

    const second = create();
    const listed = await second.list("persist");
    assert.equal(listed.length, 2);
    assert.equal(listed[0]!.evidenceRefs.length, 1);
    assert.equal(listed[0]!.relatedSkills.length, 1);
    assert.equal(
      listed.find((entry) => entry.status === "dismissed")?.dismissedReason,
      "no follow-up"
    );
    assert.equal(
      (await second.list("persist", { status: "open" })).length,
      1
    );
  });

  it("does not create opportunities from facts observed while offline", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "offline", at }),
      ])
    );
    await hub.setOnline("offline", false, START);
    await hub.observe("offline", fact(START + 1_000, null));
    assert.deepEqual(await hub.list("offline"), []);

    await hub.setOnline("offline", true, START + 2_000);
    await hub.observe("offline", fact(START + 3_000, null));
    assert.equal((await hub.list("offline")).length, 1);
  });

  it("persists detector state without signals and isolates Sessions", async () => {
    const store = createInMemoryLearningOpportunityStore();
    const registration = {
      id: "counter",
      create() {
        let count = 0;
        return {
          id: "counter",
          subscribes: ["session"] as const,
          onFact(fact: { readonly at: number }) {
            count += 1;
            return count >= 3
              ? [
                  signal({
                    key: "counter",
                    at: fact.at,
                    facts: { count },
                  }),
                ]
              : [];
          },
          snapshot() {
            return { count };
          },
          restore(value: unknown) {
            count = (value as { count: number }).count;
          },
        };
      },
    };
    const first = createLearningSignalHub({
      clock: () => START,
      store,
      limits: limits(),
    });
    first.registerDetector(registration);
    await first.observe("session-a", fact(START, null));
    await first.observe("session-a", fact(START + 1_000, null));
    await first.observe("session-b", fact(START + 2_000, null));
    assert.deepEqual(await first.list("session-a"), []);
    assert.deepEqual(await first.list("session-b"), []);

    const second = createLearningSignalHub({
      clock: () => START + 10_000,
      store,
      limits: limits(),
    });
    second.registerDetector(registration);
    await second.observe("session-a", fact(START + 11_000, null));
    await second.observe("session-b", fact(START + 12_000, null));
    const [a] = await second.list("session-a");
    assert.equal(a!.facts.count, 3);
    assert.equal(a!.occurrences, 1);
    // Session B was at 1, not 3: detector state is per Session.
    assert.deepEqual(await second.list("session-b"), []);
  });

  it("caps merged facts and reloads them without corruption", async () => {
    const store = createInMemoryLearningOpportunityStore();
    const hub = createLearningSignalHub({
      clock: () => START,
      store,
      limits: limits({ factKeysMax: 4 }),
    });
    hub.registerDetector(
      emittingDetector("facts", (data, at) => [
        signal({
          key: "facts",
          at,
          facts: data as LearningFacts,
        }),
      ])
    );
    await hub.observe("facts", fact(START, { a: 1, b: 2, c: 3, d: 4 }));
    await hub.observe(
      "facts",
      fact(START + 1_000, { e: 5, f: 6, g: 7, h: 8 })
    );
    const [opportunity] = await hub.list("facts");
    assert.deepEqual(opportunity!.facts, { e: 5, f: 6, g: 7, h: 8 });

    const reloaded = createLearningSignalHub({
      clock: () => START + 2_000,
      store,
      limits: limits({ factKeysMax: 4 }),
    });
    assert.deepEqual((await reloaded.list("facts"))[0]!.facts, {
      e: 5,
      f: 6,
      g: 7,
      h: 8,
    });
  });

  it("honours custom evidence limits when reloading", async () => {
    const store = createInMemoryLearningOpportunityStore();
    const refs = Array.from({ length: 11 }, (_, index) => ({
      type: "event" as const,
      eventId: `e-${index}`,
    }));
    const first = createLearningSignalHub({
      clock: () => START,
      store,
      limits: limits({ evidenceRefsMax: 12 }),
    });
    first.registerDetector(
      emittingDetector("refs", (_data, at) => [
        signal({ key: "refs", at, evidenceRefs: refs }),
      ])
    );
    await first.observe("refs", fact(START, null));
    assert.equal((await first.list("refs"))[0]!.evidenceRefs.length, 11);

    const second = createLearningSignalHub({
      clock: () => START + 1_000,
      store,
      limits: limits({ evidenceRefsMax: 12 }),
    });
    assert.equal((await second.list("refs"))[0]!.evidenceRefs.length, 11);
  });

  it("applies the young-Skill guard except for severe facts", async () => {
    const skill = {
      namespace: "n",
      skillId: "s",
      version: "1",
      contentHash: "h",
    };
    const build = (usage: number) => {
      const hub = createLearningSignalHub({
        clock: () => START,
        limits: limits(),
        skillUsage: async () => usage,
      });
      hub.registerDetector({
        id: "guard",
        subscribes: ["session"],
        onFact(fact) {
          return [
            {
              ...signal({ key: "young", at: fact.at }),
              relatedSkills: [skill],
            },
            {
              ...signal({
                key: "severe-young",
                at: fact.at,
                severity: "severe",
              }),
              relatedSkills: [skill],
            },
          ];
        },
      });
      return hub;
    };

    const young = build(1);
    await young.observe("guard", fact(START, null));
    assert.deepEqual(await young.drainPassive("guard", START), []);
    assert.equal((await young.list("guard", { status: "open" })).length, 2);
    assert.equal((await young.drainWakeups("guard", START)).length, 1);

    const mature = build(3);
    await mature.observe("guard", fact(START, null));
    const delivered = await mature.drainPassive("guard", START);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.opportunity.kind, "recurring_failure");

    const withoutRef = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
      skillUsage: async () => 1,
    });
    withoutRef.registerDetector(
      emittingDetector("no-ref", (_data, at) => [
        signal({ key: "no-ref", at }),
      ])
    );
    await withoutRef.observe("guard", fact(START, null));
    assert.equal(
      (await withoutRef.drainPassive("guard", START)).length,
      1
    );
  });

  it("counts escalated recurring failures against the quota", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ quotaPerHour: 4, batchMax: 2 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) => [
        signal({
          key: String(data),
          at,
          ...(data === "severe" ? { severity: "severe" as const } : {}),
        }),
      ])
    );
    await hub.observe("quota-escalation", fact(START, "recurring"));
    assert.equal(
      (await hub.drainPassive("quota-escalation", START)).length,
      1
    );
    await hub.observe("quota-escalation", fact(START + 10 * MINUTE, "recurring"));
    assert.equal(
      (await hub.drainPassive("quota-escalation", START + 10 * MINUTE)).length,
      1
    );
    await hub.observe("quota-escalation", fact(START + 30 * MINUTE, "recurring"));
    assert.deepEqual(
      await hub.drainWakeups("quota-escalation", START + 30 * MINUTE),
      []
    );
    await hub.observe("quota-escalation", fact(START + 31 * MINUTE, "severe"));
    const wakeups = await hub.drainWakeups(
      "quota-escalation",
      START + 31 * MINUTE
    );
    assert.equal(wakeups.length, 1);
    assert.equal(wakeups[0]!.opportunity.severity, "severe");
  });

  it("requires per-Session registration for stateful detectors", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    assert.throws(
      () =>
        hub.registerDetector({
          id: "stateful",
          subscribes: ["session"],
          onFact() {
            return [];
          },
          snapshot() {
            return 0;
          },
        }),
      LearningHubError
    );
    hub.registerDetector({
      id: "factory",
      create() {
        return {
          id: "different",
          subscribes: [],
          onFact() {
            return [];
          },
        };
      },
    });
    await expectCode(() => hub.list("factory"), "invalid_input");

    const opened = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    await opened.list("opened");
    assert.throws(
      () =>
        opened.registerDetector(
          emittingDetector("late", () => [])
        ),
      LearningHubError
    );
  });

  it("retries a failed load instead of poisoning the Session", async () => {
    let calls = 0;
    const store = {
      async load(): Promise<LearningHubSnapshot | null> {
        calls += 1;
        if (calls <= 1) {
          throw new Error("transient read failure");
        }
        return null;
      },
      async save() {
        return undefined;
      },
    };
    const hub = createLearningSignalHub({
      clock: () => START,
      store: store as never,
      limits: limits(),
    });
    await Promise.all([
      assert.rejects(() => hub.list("retry"), /transient/),
      assert.rejects(() => hub.list("retry"), /transient/),
    ]);
    assert.deepEqual(await hub.list("retry"), []);
  });

  it("does not tick detectors while offline", async () => {
    let ticks = 0;
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector({
      id: "tick-count",
      subscribes: ["session"],
      onFact() {
        return [];
      },
      tick() {
        ticks += 1;
        return [];
      },
    });
    await hub.setOnline("offline-tick", false, START);
    await hub.tick("offline-tick");
    assert.equal(ticks, 0);
  });

  it("rejects an invalid usage lookup result", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
      skillUsage: async () => -1,
    });
    hub.registerDetector({
      id: "usage",
      subscribes: ["session"],
      onFact(fact) {
        return [
          {
            ...signal({ key: "usage", at: fact.at }),
            relatedSkills: [
              {
                namespace: "n",
                skillId: "s",
                version: "1",
                contentHash: "h",
              },
            ],
          },
        ];
      },
    });
    await hub.observe("usage", fact(START, null));
    await expectCode(
      () => hub.drainPassive("usage", START),
      "invalid_input"
    );
  });

  it("uses the full 10/20/40/80/120 minute recurring backoff", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "full-backoff", at }),
      ])
    );
    const hours = (minutes: number) => START + minutes * MINUTE;
    await hub.observe("full-backoff", fact(hours(0), null));
    assert.equal((await hub.drainPassive("full-backoff", hours(0))).length, 1);
    await hub.observe("full-backoff", fact(hours(1), null));
    assert.deepEqual(await hub.drainPassive("full-backoff", hours(9)), []);
    assert.equal((await hub.drainPassive("full-backoff", hours(10))).length, 1);
    await hub.observe("full-backoff", fact(hours(11), null));
    assert.deepEqual(await hub.drainWakeups("full-backoff", hours(29)), []);
    assert.equal((await hub.drainWakeups("full-backoff", hours(30))).length, 1);
    await hub.observe("full-backoff", fact(hours(31), null));
    assert.deepEqual(await hub.drainWakeups("full-backoff", hours(69)), []);
    assert.equal((await hub.drainWakeups("full-backoff", hours(70))).length, 1);
    await hub.observe("full-backoff", fact(hours(71), null));
    assert.deepEqual(await hub.drainWakeups("full-backoff", hours(149)), []);
    const fifth = await hub.drainWakeups("full-backoff", hours(150));
    assert.equal(fifth.length, 1);
    assert.equal(fifth[0]!.delivery, "deliberate_wakeup");
    await hub.observe("full-backoff", fact(hours(151), null));
    assert.deepEqual(await hub.drainWakeups("full-backoff", hours(269)), []);
    const sixth = await hub.drainWakeups("full-backoff", hours(270));
    assert.equal(sixth.length, 1);
    assert.equal(sixth[0]!.delivery, "deliberate_wakeup");
  });

  it("does not drain while offline", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "offline-drain", at }),
      ])
    );
    await hub.observe("offline-drain", fact(START, null));
    await hub.setOnline("offline-drain", false, START);
    assert.deepEqual(
      await hub.drainPassive("offline-drain", START + MINUTE),
      []
    );
    assert.deepEqual(
      await hub.drainWakeups("offline-drain", START + MINUTE),
      []
    );
    assert.equal(
      (await hub.list("offline-drain", { status: "open" })).length,
      1
    );
    await hub.setOnline("offline-drain", true, START + 2 * MINUTE);
    assert.equal(
      (await hub.drainPassive("offline-drain", START + 2 * MINUTE)).length,
      1
    );
  });

  it("applies the young-Skill guard to skill_underperforming", async () => {
    const skill = {
      namespace: "n",
      skillId: "s",
      version: "1",
      contentHash: "h",
    };
    const build = (usage: number) => {
      const hub = createLearningSignalHub({
        clock: () => START,
        limits: limits(),
        skillUsage: async () => usage,
      });
      hub.registerDetector({
        id: "underperforming",
        subscribes: ["session"],
        onFact(fact) {
          return [
            {
              ...signal({
                key: "underperforming",
                at: fact.at,
                kind: "skill_underperforming",
              }),
              relatedSkills: [skill],
            },
          ];
        },
      });
      return hub;
    };
    const young = build(1);
    await young.observe("underperforming", fact(START, null));
    assert.deepEqual(
      await young.drainPassive("underperforming", START),
      []
    );
    const mature = build(3);
    await mature.observe("underperforming", fact(START, null));
    assert.equal(
      (await mature.drainPassive("underperforming", START)).length,
      1
    );
  });

  it("rejects fractional wall-clock inputs that would corrupt persistence", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "fractional", at: Math.trunc(at) }),
      ])
    );
    await hub.observe("fractional", fact(START, null));
    await expectCode(
      () => hub.drainPassive("fractional", START + 0.5),
      "invalid_input"
    );
    await expectCode(
      () => hub.drainWakeups("fractional", START + 0.5),
      "invalid_input"
    );
    const [opportunity] = await hub.list("fractional");
    await expectCode(
      () =>
        hub.snooze(
          "fractional",
          opportunity!.opportunityId,
          START + 10_000,
          START + 0.5
        ),
      "invalid_input"
    );
    await expectCode(
      () => hub.flag("fractional", {
        note: "x",
        evidenceRefs: [{ type: "event", eventId: "e" }],
      }, START + 0.5),
      "invalid_input"
    );
    // The rejected calls did not write fractional state.
    assert.equal((await hub.list("fractional"))[0]!.status, "open");
  });

  it("fails closed when a detector cannot restore its snapshot", async () => {
    const snapshot: LearningHubSnapshot = {
      version: 1,
      online: true,
      onlineMs: 0,
      opportunities: [],
      detectors: { bad: { corrupt: true } },
      deliveries: [],
    };
    const hub = createLearningSignalHub({
      clock: () => START,
      store: {
        async load() {
          return snapshot;
        },
        async save() {
          return undefined;
        },
      },
      limits: limits(),
    });
    hub.registerDetector({
      id: "bad",
      create() {
        return {
          id: "bad",
          subscribes: [],
          onFact() {
            return [];
          },
          restore() {
            throw new Error("invalid detector snapshot");
          },
        };
      },
    });
    await expectCode(() => hub.list("restore"), "corrupt");
  });

  it("evicts the oldest opportunities beyond the store cap", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ maxOpportunities: 2 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) => [
        signal({ key: String(data), at }),
      ])
    );
    await hub.observe("cap", fact(START, "a"));
    await hub.observe("cap", fact(START, "b"));
    await hub.observe("cap", fact(START, "c"));
    const listed = await hub.list("cap");
    assert.equal(listed.length, 2);
    const keys = listed.map((entry) => entry.key);
    assert.equal(new Set(keys).size, 2);
    assert.ok(keys.every((key) => ["a", "b", "c"].includes(key)));
  });

  it("shortens a notable cooldown when the same key becomes severe", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("severity", (data, at) => [
        signal({
          key: "severity",
          at,
          ...(data === "severe" ? { severity: "severe" as const } : {}),
        }),
      ])
    );
    await hub.observe("severity", fact(START, "notable"));
    assert.equal((await hub.drainPassive("severity", START)).length, 1);
    await hub.observe("severity", fact(START + MINUTE, "severe"));
    assert.deepEqual(
      await hub.drainWakeups("severity", START + 2 * MINUTE),
      []
    );
    assert.equal(
      (await hub.drainWakeups("severity", START + 3 * MINUTE)).length,
      1
    );
  });

  it("accepts a valid custom recurring backoff array", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ recurringBackoffMs: [1_000, 2_000] }),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "custom-backoff", at }),
      ])
    );
    await hub.observe("custom-backoff", fact(START, null));
    assert.equal(
      (await hub.drainPassive("custom-backoff", START)).length,
      1
    );
    await hub.observe("custom-backoff", fact(START + 1, null));
    assert.deepEqual(
      await hub.drainPassive("custom-backoff", START + 999),
      []
    );
    assert.equal(
      (await hub.drainPassive("custom-backoff", START + 1_000)).length,
      1
    );
  });

  it("caps each passive drain at the batch maximum", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ batchMax: 4, batchWindowMs: 180_000 }),
    });
    hub.registerDetector(
      emittingDetector("echo", (data, at) => [
        signal({ key: String(data), at }),
      ])
    );
    for (const key of ["a", "b", "c", "d", "e"]) {
      await hub.observe("burst", fact(START, key));
    }
    assert.equal((await hub.drainPassive("burst", START)).length, 4);
    assert.equal(
      (await hub.drainPassive("burst", START + 180_000)).length,
      1
    );
  });

  it("rejects timestamps outside the Date range", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    hub.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "range", at }),
      ])
    );
    await hub.observe("range", fact(START, null));
    const tooLarge = 8_640_000_000_000_001;
    await expectCode(
      () => hub.drainPassive("range", tooLarge),
      "invalid_input"
    );
    const [opportunity] = await hub.list("range");
    await expectCode(
      () => hub.snooze("range", opportunity!.opportunityId, tooLarge),
      "invalid_input"
    );
    await expectCode(
      () =>
        hub.flag("range", {
          note: "x",
          evidenceRefs: [{ type: "event", eventId: "e" }],
          remindAt: tooLarge,
        }),
      "invalid_input"
    );
  });

  it("does not mark earlier candidates when a later guard rejects", async () => {
    const good = {
      namespace: "n",
      skillId: "good",
      version: "1",
      contentHash: "h",
    };
    const bad = { ...good, skillId: "bad" };
    let nextId = 0;
    const hub = createLearningSignalHub({
      clock: () => START,
      // Both candidates must share one batch, ordered good then bad by
      // opportunityId; otherwise the cap can hide the bad guard.
      limits: limits({ batchMax: 2 }),
      generateId: (prefix) => `${prefix}-${++nextId}`,
      skillUsage: async (ref) => (ref.skillId === "bad" ? -1 : 3),
    });
    hub.registerDetector({
      id: "guards",
      subscribes: ["session"],
      onFact(fact) {
        return [
          {
            ...signal({ key: "good", at: fact.at }),
            relatedSkills: [good],
          },
          {
            ...signal({ key: "bad", at: fact.at }),
            relatedSkills: [bad],
          },
        ];
      },
    });
    await hub.observe("guards", fact(START, null));
    await expectCode(
      () => hub.drainPassive("guards", START),
      "invalid_input"
    );
    const listed = await hub.list("guards");
    assert.equal(listed.length, 2);
    assert.ok(listed.every((entry) => entry.status === "open"));
  });

  it("evicts excess opportunities on load and clears stale snoozes", async () => {
    const store = createInMemoryLearningOpportunityStore();
    let index = 0;
    const first = createLearningSignalHub({
      clock: () => START,
      store,
      limits: limits({ maxOpportunities: 10 }),
    });
    first.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: `load-${++index}`, at }),
      ])
    );
    await first.observe("load", fact(START, null));
    await first.observe("load", fact(START + 1_000, null));
    await first.observe("load", fact(START + 2_000, null));

    const second = createLearningSignalHub({
      clock: () => START + 3_000,
      store,
      limits: limits({ maxOpportunities: 2 }),
    });
    assert.equal((await second.list("load")).length, 2);

    const snoozed = createLearningSignalHub({
      clock: () => START,
      limits: limits(),
    });
    snoozed.registerDetector(
      emittingDetector("echo", (_data, at) => [
        signal({ key: "snooze-clear", at }),
      ])
    );
    await snoozed.observe("snooze-clear", fact(START, null));
    const [created] = await snoozed.list("snooze-clear");
    await snoozed.snooze(
      "snooze-clear",
      created!.opportunityId,
      START + 5_000
    );
    await snoozed.drainPassive("snooze-clear", START + 5_000);
    assert.equal(
      (await snoozed.list("snooze-clear"))[0]!.snoozedUntil,
      undefined
    );
  });

  it("persists to the file store and fails closed on corrupt JSON", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-learning-"));
    try {
      const store = createFileLearningOpportunityStore({ dataDir });
      const hub = createLearningSignalHub({
        clock: () => START,
        store,
        limits: limits(),
      });
      hub.registerDetector(
        emittingDetector("echo", (_data, at) => [
          signal({ key: "file", at }),
        ])
      );
      await hub.observe("file", fact(START, null));

      const reloaded = createLearningSignalHub({
        clock: () => START + 10_000,
        store,
        limits: limits(),
      });
      assert.equal((await reloaded.list("file")).length, 1);
      const rawSnapshot = await readFile(
        join(dataDir, "sessions", "file", "learning-opportunities.json"),
        "utf8"
      );
      assert.equal(
        rawSnapshot.includes("\n"),
        false,
        "learning-opportunities.json should be persisted as compact JSON"
      );

      await writeFile(
        join(dataDir, "sessions", "file", "learning-opportunities.json"),
        "{not json",
        "utf8"
      );
      const corrupt = createLearningSignalHub({
        clock: () => START,
        store,
        limits: limits(),
      });
      await expectCode(() => corrupt.list("file"), "corrupt");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("coalesces burst persistence across queued observe calls and skips saves for unsubscribed stateful sources", async () => {
    const saved: LearningHubSnapshot[] = [];
    const store = {
      async load() {
        return saved.length === 0 ? null : saved[saved.length - 1]!;
      },
      async save(_sessionKey: string, snapshot: LearningHubSnapshot) {
        saved.push(snapshot);
      },
    };
    const hub = createLearningSignalHub({
      clock: () => START,
      store,
      limits: limits(),
    });
    hub.registerDetector({
      id: "world-only",
      create() {
        let count = 0;
        return {
          id: "world-only",
          subscribes: ["world_ingest"],
          onFact() {
            count += 1;
            return [];
          },
          snapshot() {
            return { count };
          },
          restore(value: unknown) {
            if (
              typeof value === "object" &&
              value !== null &&
              typeof (value as { count?: unknown }).count === "number"
            ) {
              count = (value as { count: number }).count;
            }
          },
        };
      },
    });

    // Unsubscribed source should not dirty or persist stateful detectors.
    await hub.observe("burst", {
      source: "event",
      at: START,
      data: { type: "noise" },
    });
    assert.equal(saved.length, 0);

    // A concurrent burst of 20 subscribed facts followed by drainPassive should
    // coalesce disk persistence instead of writing 20 separate snapshots.
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i += 1) {
      ops.push(
        hub.observe("burst", {
          source: "world_ingest",
          at: START + i,
          data: { n: i },
        })
      );
    }
    ops.push(hub.drainPassive("burst", START + 25));
    await Promise.all(ops);

    assert.equal(saved.length, 1, "burst + drainPassive should flush once");
    assert.deepEqual(saved[0]!.detectors["world-only"], { count: 20 });

    // A single awaited observe call still persists immediately before returning.
    await hub.observe("burst", {
      source: "world_ingest",
      at: START + 30,
      data: { n: 20 },
    });
    assert.equal(saved.length, 2);
    assert.deepEqual(saved[1]!.detectors["world-only"], { count: 21 });
  });

  it("delivers higher-priority opportunities ahead of newer effect reverts in three-slot passive batches", async () => {
    const hub = createLearningSignalHub({ clock: () => START });
    hub.registerDetector(emittingDetector("echo", data => data as LearningSignal[]));
    const kinds = [
      "untried_candidate", "agent_flagged", "repeated_success_sequence", "skill_thrash", "setback",
      "repeated_preemption",
      "effect_reverted", "effect_reverted", "effect_reverted",
    ] as const;
    for (const [index, kind] of kinds.entries()) {
      const at = START + index;
      await hub.observe("tail", fact(at, [signal({ key: `signal-${index}`, kind, at })]));
    }
    for (const expected of [
      ["repeated_success_sequence", "agent_flagged", "untried_candidate"],
      ["repeated_preemption", "setback", "effect_reverted"],
    ]) {
      const batch = await hub.drainPassive("tail", START + kinds.length, 3);
      assert.deepEqual(batch.map(entry => entry.opportunity.kind), expected);
    }
  });

  it("ranks an older redelivered workflow ahead of a fresh single-skill batch within the sequence slots", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      limits: limits({ batchMax: 3, keyCooldownMs: 0 }),
    });
    hub.registerDetector(emittingDetector("sequences", (data, at) => {
      const pattern = String(data);
      return [signal({ key: pattern, kind: "repeated_success_sequence", facts: { pattern }, at })];
    }));
    await hub.observe("patterns", fact(START, "recurring_workflow"));
    assert.equal((await hub.drainPassive("patterns", START)).length, 1);

    await hub.observe("patterns", fact(START + 1, "recurring_workflow"));
    await hub.flag("patterns", {
      note: "observed",
      evidenceRefs: [{ type: "event", eventId: "event-1" }],
    }, START + 2);
    await hub.observe("patterns", fact(START + 3, "single_skill_batch"));
    const batch = await hub.drainPassive("patterns", START + 3);
    assert.deepEqual(
      batch.map(({ opportunity }) => [opportunity.facts.pattern ?? opportunity.kind, opportunity.deliveryCount]),
      [["recurring_workflow", 2], ["agent_flagged", 1], ["single_skill_batch", 1]]
    );
  });

  it("prioritizes repeated_success_sequence and agent_flagged over noisy recurring_failure bursts and diversifies per skill", async () => {
    let idSeq = 0;
    const hub = createLearningSignalHub({
      clock: () => START,
      generateId: () => `opp_${String(++idSeq).padStart(4, "0")}`,
      limits: limits({ batchMax: 4, batchWindowMs: 180_000, quotaPerHour: 12 }),
    });
    const skillAlpha = {
      namespace: "game",
      skillId: "alpha",
      version: "1.0.0",
      contentHash: "sha256:alpha",
    };
    const skillBeta = {
      namespace: "game",
      skillId: "beta",
      version: "1.0.0",
      contentHash: "sha256:beta",
    };
    hub.registerDetector(
      emittingDetector("priority-feed", (data, at) => {
        const input = data as Omit<Parameters<typeof signal>[0], "at"> & {
          readonly relatedSkills?: readonly {
            readonly namespace: string;
            readonly skillId: string;
            readonly version: string;
            readonly contentHash: string;
          }[];
        };
        return [
          {
            ...signal({ ...input, at }),
            ...(input.relatedSkills === undefined
              ? {}
              : { relatedSkills: input.relatedSkills }),
          },
        ];
      })
    );

    // Emit four noisy recurring_failure signals for skillAlpha first (lowest IDs).
    for (let i = 0; i < 4; i += 1) {
      await hub.observe(
        "prio",
        fact(START + i * 1000, {
          key: `recurring:alpha:err_${i}`,
          kind: "recurring_failure",
          relatedSkills: [skillAlpha],
        })
      );
    }
    // Emit one recurring_failure for skillBeta, plus high-value authoring & flagged items.
    await hub.observe(
      "prio",
      fact(START + 5_000, {
        key: "recurring:beta:err_0",
        kind: "recurring_failure",
        relatedSkills: [skillBeta],
      })
    );
    await hub.observe(
      "prio",
      fact(START + 6_000, {
        key: "repeated-workflow:abc",
        kind: "repeated_success_sequence",
        relatedSkills: [skillAlpha, skillBeta],
      })
    );
    await hub.observe(
      "prio",
      fact(START + 7_000, {
        key: "agent:lesson_1",
        kind: "agent_flagged",
        source: "agent",
      })
    );

    const batch = await hub.drainPassive("prio", START + 8_000);
    assert.equal(batch.length, 4);
    assert.deepEqual(
      batch.map((d) => d.opportunity.kind),
      [
        "agent_flagged",
        "repeated_success_sequence",
        "recurring_failure",
        "recurring_failure",
      ]
    );
    // The two noisy failure slots in the batch must diversify across beta & alpha rather than taking two from alpha.
    const failureSkills = batch
      .slice(2)
      .map((d) => d.opportunity.relatedSkills[0]?.skillId);
    assert.deepEqual(failureSkills, ["beta", "alpha"]);

    // Deferred backfill + freshness tie-breaker:
    // Re-trigger beta (deliveryCount=1) and add a fresh beta error (deliveryCount=0)
    // plus a skill-less Tier-2 item. Fresh beta beats re-delivered beta, and deferred
    // same-skill items backfill up to batchMax.
    await hub.observe(
      "prio",
      fact(START + 9_000, {
        key: "recurring:no-skill:err",
        kind: "recurring_failure",
      })
    );
    await hub.observe(
      "prio",
      fact(START + 10_000, {
        key: "recurring:beta:err_fresh",
        kind: "recurring_failure",
        relatedSkills: [skillBeta],
      })
    );
    // Re-trigger previously delivered beta after its 10m recurring cooldown.
    await hub.observe(
      "prio",
      fact(START + 11 * MINUTE, {
        key: "recurring:beta:err_0",
        kind: "recurring_failure",
        relatedSkills: [skillBeta],
      })
    );
    const secondBatch = await hub.drainPassive("prio", START + 11 * MINUTE);
    assert.equal(secondBatch.length, 4, "deferred same-skill items backfill up to batchMax");
    // Fresh beta (deliveryCount 0 -> 1) beats newer re-delivered beta (deliveryCount 1 -> 2),
    // and deferred same-skill items backfill slot 4.
    assert.equal(
      secondBatch.some((entry) => entry.opportunity.key === "recurring:beta:err_fresh"),
      true
    );
    assert.equal(
      secondBatch.some((entry) => entry.opportunity.key === "recurring:no-skill:err"),
      true
    );
    assert.equal(
      secondBatch.every((entry) => entry.opportunity.deliveryCount === 1),
      true,
      "all four fresh Tier-2 items must beat the re-delivered beta item"
    );
  });

  it("delivers chronic failures across consecutive batches of success sequences", async () => {
    const hub = passiveBatchHub();
    const underperforming = signal({
      key: "underperforming:entity.engage", kind: "skill_underperforming", at: START,
      facts: { trials: 40, failures: 40, successRate: 0 },
    });
    const recurring = signal({
      key: "recurring:entity.engage:target_not_observed", kind: "recurring_failure", at: START,
    });
    await hub.observe("chronic", fact(START, [
      ...successSequences(12), ...Array.from({ length: 24 }, () => recurring), underperforming,
    ]));

    const first = await hub.drainPassive("chronic", START, 4);
    assert.deepEqual(first.map(({ opportunity }) => opportunity.key), [
      "workflow-0", "workflow-1", "workflow-2", underperforming.key,
    ]);

    await hub.observe("chronic", fact(START, [underperforming]));
    const second = await hub.drainPassive("chronic", START + 20 * MINUTE, 4);
    assert.deepEqual(second.map(({ opportunity }) => opportunity.key), [
      "workflow-3", "workflow-4", "workflow-5", recurring.key,
    ]);
    assert.equal(second[3]!.opportunity.occurrences, 24);
    assert.equal(second[3]!.opportunity.deliveryCount, 1);
  });

  it("fills passive batches with workflows while the noisy allowance is spent and reserves a slot when it renews", async () => {
    const hub = passiveBatchHub({ limits: { batchWindowMs: 0 } });
    for (let index = 0; index < 6; index++) {
      const alarm = signal({ key: `revert-${index}`, kind: "effect_reverted", at: START });
      await hub.observe("allowance", fact(START, [alarm]));
      const delivered = await hub.drainPassive("allowance", START, 1);
      assert.deepEqual(delivered.map(({ opportunity }) => opportunity.key), [alarm.key]);
    }
    const failure = signal({
      key: "underperforming:move.retreat", kind: "skill_underperforming", at: START,
    });
    await hub.observe("allowance", fact(START, [...successSequences(8), failure]));
    const hour = START + 60 * MINUTE;
    for (const [at, expected] of [
      [hour - 1, ["workflow-0", "workflow-1", "workflow-2", "workflow-3"]],
      [hour, ["workflow-4", "workflow-5", "workflow-6", failure.key]],
    ] as const) {
      const batch = await hub.drainPassive("allowance", at, 4);
      assert.deepEqual(batch.map(({ opportunity }) => opportunity.key), expected, `drain at ${at}`);
    }
  });

  it("keeps transient alarms behind workflows until a recurring failure reaches three occurrences", async () => {
    const hub = passiveBatchHub();
    const recurring = signal({ key: "recurring:brief", kind: "recurring_failure", at: START });
    await hub.observe("transient", fact(START, [
      ...successSequences(8),
      signal({ key: "revert", kind: "effect_reverted", at: START }),
      signal({ key: "thrash", kind: "skill_thrash", at: START }),
      recurring, recurring,
    ]));
    const first = await hub.drainPassive("transient", START, 4);
    assert.deepEqual(first.map(({ opportunity }) => opportunity.key), [
      "workflow-0", "workflow-1", "workflow-2", "workflow-3",
    ]);

    await hub.observe("transient", fact(START, [recurring]));
    const second = await hub.drainPassive("transient", START, 4);
    assert.deepEqual(second.map(({ opportunity }) => opportunity.key), [
      "workflow-4", "workflow-5", "workflow-6", recurring.key,
    ]);
    assert.equal(second[3]!.opportunity.occurrences, 3);
  });

  it("replaces only the last workflow in a requested batch with at least four slots and three workflows", async () => {
    for (const [batchMax, limit, workflowCount, expected] of [
      [4, 3, 3, ["workflow-0", "workflow-1", "workflow-2"]],
      [4, 4, 2, ["workflow-0", "workflow-1", "flag-0", "flag-1"]],
      [4, 4, 3, ["workflow-0", "workflow-1", "failure", "flag-0"]],
      [6, 4, 6, ["workflow-0", "workflow-1", "workflow-2", "failure"]],
    ] as const) {
      const hub = passiveBatchHub({ limits: { batchMax } });
      await hub.observe("size", fact(START, [
        signal({ key: "flag-0", kind: "agent_flagged", at: START }),
        signal({ key: "flag-1", kind: "agent_flagged", at: START }),
        signal({ key: "failure", kind: "skill_underperforming", at: START }),
      ]));
      await hub.observe("size", fact(START + 1, successSequences(workflowCount, START + 1)));
      const batch = await hub.drainPassive("size", START + 1, limit);
      assert.deepEqual(
        batch.map(({ opportunity }) => opportunity.key),
        expected,
        `batchMax=${batchMax}, limit=${limit}, workflows=${workflowCount}`
      );
    }
    const hub = passiveBatchHub();
    await expectCode(() => hub.drainPassive("size", START, 0), "invalid_input");
  });

  it("ranks only the reserved failure by recent activity, last observation, and opportunity ID", async () => {
    const alarmIds = ["a", "z", "m", "b"];
    let nextWorkflow = 0;
    const hub = passiveBatchHub({
      generateId: () => alarmIds.shift() ?? `sequence-${nextWorkflow++}`,
    });
    for (const [at, keys] of [
      [START, ["fewer", "older-high-id", "older-low-id", "older-low-id"]],
      [START + 1, ["newer", "newer", "older-high-id"]],
    ] as const) {
      const failures = keys.map(key => signal({ key, kind: "skill_underperforming", at }));
      await hub.observe("rank", fact(at, failures));
    }
    const at = START + 2;
    await hub.observe("rank", fact(at, successSequences(6, at)));
    // `newer`, `older-high-id`, and `older-low-id` all share
    // occurrencesSinceDelivery=2. `newer` and `older-high-id` were last seen
    // at START+1, so the ID tie-break (`sequence-0` < `z`) reserves `newer`
    // first. The next batch skips it (delivered) and takes `older-high-id`
    // over the older `older-low-id`.
    for (const expected of [
      ["workflow-0", "workflow-1", "workflow-2", "newer"],
      ["workflow-3", "workflow-4", "workflow-5", "older-high-id"],
    ]) {
      const batch = await hub.drainPassive("rank", at, 4);
      assert.deepEqual(batch.map(({ opportunity }) => opportunity.key), expected);
    }
  });

  it("reserves the chronic slot for fresh activity instead of a lifetime-inflated failure", async () => {
    const workflow = (index: number, at: number) =>
      signal({ key: `workflow-${index}`, kind: "repeated_success_sequence", at });
    for (const { label, staleRecurrencesSinceDelivery } of [
      { label: "no activity since delivery", staleRecurrencesSinceDelivery: 0 },
      { label: "less activity than the fresh failure", staleRecurrencesSinceDelivery: 1 },
    ]) {
      const hub = passiveBatchHub();
      const stale = signal({ key: "recurring:stale:error", kind: "recurring_failure", at: START });
      // One key observed 173 times inflates the lifetime count while the
      // detector's own window stays small.
      await hub.observe("fresh-slot", fact(START, [
        ...Array.from({ length: 173 }, () => stale),
        ...Array.from({ length: 12 }, (_, index) => workflow(index, START)),
      ]));
      const inflated = (await hub.list("fresh-slot"))
        .find((opportunity) => opportunity.key === stale.key)!;
      assert.equal(inflated.occurrences, 173, label);

      // The first batch reserves the still-fresh stale failure.
      const first = await hub.drainPassive("fresh-slot", START, 4);
      assert.equal(first.at(-1)!.opportunity.key, stale.key, label);

      // A separate failure recurs three times, is delivered once, then is
      // observed four more times while the stale one stays quiet.
      const fresh = signal({ key: "recurring:fresh:error", kind: "recurring_failure", at: START + 11 * MINUTE });
      await hub.observe("fresh-slot", fact(START + 11 * MINUTE, [
        fresh, fresh, fresh,
        ...Array.from({ length: 6 }, (_, offset) => workflow(12 + offset, START + 11 * MINUTE)),
      ]));
      const second = await hub.drainPassive("fresh-slot", START + 11 * MINUTE, 4);
      assert.equal(second.at(-1)!.opportunity.key, fresh.key, label);

      await hub.observe("fresh-slot", fact(START + 40 * MINUTE, [
        ...Array.from({ length: 4 }, () =>
          signal({ key: fresh.key, kind: "recurring_failure", at: START + 40 * MINUTE })),
        ...Array.from({ length: staleRecurrencesSinceDelivery }, () =>
          signal({ key: stale.key, kind: "recurring_failure", at: START + 40 * MINUTE })),
        ...Array.from({ length: 12 }, (_, offset) => workflow(18 + offset, START + 40 * MINUTE)),
      ]));
      const third = await hub.drainPassive("fresh-slot", START + 40 * MINUTE, 4);
      assert.equal(third.at(-1)!.opportunity.key, fresh.key, label);
      assert.equal(
        third.some(({ opportunity }) => opportunity.key === stale.key),
        false,
        label
      );
    }
  });

  it("does not let guarded young skill failures starve mature chronic failures or shrink workflow batches", async () => {
    const youngSkill = { namespace: "mc", skillId: "mining.young_derived", version: "1.0.0", contentHash: "h1" };
    const matureSkill = { namespace: "mc", skillId: "entity.engage", version: "1.0.0", contentHash: "h2" };
    const hub = passiveBatchHub({
      youngSkillUsageThreshold: 5,
      skillUsage: async (ref) => (ref.skillId === "mining.young_derived" ? 1 : 20),
    });
    const youngUnderperforming = {
      ...signal({ key: "underperforming:mining.young_derived", kind: "skill_underperforming", at: START }),
      relatedSkills: [youngSkill],
    };
    const youngBriefFailure = {
      ...signal({ key: "recurring:mining.young_derived:err", kind: "recurring_failure", at: START }),
      relatedSkills: [youngSkill],
    };
    const matureChronic = {
      ...signal({ key: "recurring:entity.engage:target_not_observed", kind: "recurring_failure", at: START + 1 }),
      relatedSkills: [matureSkill],
    };
    await hub.observe("young-guard", fact(START, [
      youngUnderperforming, youngUnderperforming, youngBriefFailure,
    ]));
    await hub.observe("young-guard", fact(START + 1, [
      ...successSequences(7, START + 1), matureChronic, matureChronic, matureChronic,
    ]));

    const first = await hub.drainPassive("young-guard", START + 1, 4);
    assert.deepEqual(first.map(({ opportunity }) => opportunity.key), [
      "workflow-0", "workflow-1", "workflow-2", matureChronic.key,
    ]);
    const second = await hub.drainPassive("young-guard", START + 1, 4);
    assert.deepEqual(second.map(({ opportunity }) => opportunity.key), [
      "workflow-3", "workflow-4", "workflow-5", "workflow-6",
    ]);

    await hub.observe("young-guard", fact(START + 2, [
      signal({ key: "workflow-7", kind: "repeated_success_sequence", at: START + 2 }),
      signal({ key: "workflow-8", kind: "repeated_success_sequence", at: START + 2 }),
    ]));
    assert.deepEqual(await hub.drainPassive("young-guard", START + 2, 4), []);
    const third = await hub.drainPassive("young-guard", START + 2 + 3 * MINUTE, 4);
    assert.deepEqual(third.map(({ opportunity }) => opportunity.key), [
      "workflow-7", "workflow-8",
    ]);
  });

  it("caps noisy alarms at 6 per online hour under default quotaPerHour=24 while preserving 18 slots for workflow learning", async () => {
    const hub = createLearningSignalHub({ clock: () => START });
    hub.registerDetector(
      emittingDetector("mixed", (data, at) => {
        const item = data as { readonly key: string; readonly kind: LearningSignal["kind"] };
        return [signal({ key: item.key, kind: item.kind, at })];
      })
    );
    for (let idx = 0; idx < 10; idx += 1) {
      await hub.observe(
        "quota-24",
        fact(START + idx, { key: `noisy-${idx}`, kind: "recurring_failure" })
      );
    }
    const noisyDelivered: string[] = [];
    for (let drain = 0; drain < 4; drain += 1) {
      const out = await hub.drainPassive("quota-24", START + 100 + drain);
      noisyDelivered.push(...out.map((entry) => entry.opportunity.key));
    }
    assert.equal(
      noisyDelivered.length,
      6,
      "noisy alarm tier must stop at 6 deliveries within the hour even when quotaPerHour is 24"
    );

    for (let idx = 0; idx < 20; idx += 1) {
      await hub.observe(
        "quota-24",
        fact(START + 200 + idx, {
          key: `workflow-${idx}`,
          kind: "repeated_success_sequence",
        })
      );
    }
    const workflowDelivered: string[] = [];
    for (let drain = 0; drain < 6; drain += 1) {
      const out = await hub.drainPassive("quota-24", START + 400 + drain);
      workflowDelivered.push(...out.map((entry) => entry.opportunity.key));
    }
    assert.equal(
      workflowDelivered.length,
      18,
      "remaining 18 slots of default quotaPerHour=24 must remain available for non-noisy workflow opportunities"
    );
  });
});
