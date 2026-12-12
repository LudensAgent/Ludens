import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createEffectRevertedDetector,
  createGenericLearningDetectorRegistrations,
  createRecurringFailureDetector,
  createRepeatedPreemptionDetector,
  createRepeatedSuccessSequenceDetector,
  createSetbackDetector,
  createSkillThrashDetector,
  LEARNING_WINDOW_MS,
  MAX_TRACKED_KEYS,
  type ExecutionFactData,
  type ExecutionPerformer,
  type ExecutionStatus,
  type GameEventFactData,
  type ReflexPreemptionFactData,
  type SetbackDeclaration,
  type WorldChangeFactData,
} from "@ludensagent/composition/learning-detectors";
import type {
  LearningDetector,
  LearningDetectorContext,
  LearningFact,
  LearningSignal,
} from "@ludensagent/composition/learning-signals";
import type { SkillRef } from "@ludensagent/capabilities/contracts";

const START = Date.parse("2026-11-20T00:00:00.000Z");
const MINUTE = 60_000;
const REF_A: SkillRef = {
  namespace: "n",
  skillId: "a",
  version: "1",
  contentHash: "ha",
};
const REF_B: SkillRef = {
  namespace: "n",
  skillId: "b",
  version: "1",
  contentHash: "hb",
};

function context(onlineAt: number): LearningDetectorContext {
  return { sessionKey: "s", onlineAt, wallAt: START + onlineAt };
}

function executionFact(
  at: number,
  data: Partial<ExecutionFactData> & {
    executionId: string;
    skillRef: SkillRef;
    runId: string;
  }
): LearningFact {
  return {
    source: "execution",
    at,
    data: {
      inputSignature: "same",
      status: "completed" as ExecutionStatus,
      performedBy: "agent_tool" as ExecutionPerformer,
      worldChanged: true,
      ...data,
    } satisfies ExecutionFactData,
  };
}

function sessionFact(at: number, runId: string): LearningFact {
  return { source: "session", at, data: { kind: "run_finished", runId } };
}

function preemption(
  detector: LearningDetector, onlineAt: number, overrides: Partial<ReflexPreemptionFactData> = {},
  wallAt = START + onlineAt
) {
  const data: ReflexPreemptionFactData = {
    kind: "reflex_preemption", orderId: "order-a", eventType: "state.changed", skill: REF_A,
    cancelledExecutionIds: [`exec-${onlineAt}`], ...overrides,
  };
  return detector.onFact({ source: "session", at: wallAt, data }, { ...context(onlineAt), wallAt });
}

function worldFact(at: number, data: WorldChangeFactData): LearningFact {
  return { source: "world_ingest", at, data };
}

function changeProperty(
  detector: LearningDetector,
  at: number,
  previousValue: unknown,
  value: unknown,
  details: Partial<Omit<WorldChangeFactData, "previousValue" | "value">> = {}
) {
  return detector.onFact(worldFact(at, {
    subjectKey: "asset", propertyKey: "quantity", previousValue, value, ...details,
  }), context(at));
}

function eventFact(at: number, data: GameEventFactData): LearningFact {
  return { source: "event", at, data };
}

function feedRun(
  detector: LearningDetector,
  input: {
    runId: string;
    at: number;
    signature: string;
    refs: readonly SkillRef[];
    worldChanged?: boolean;
    status?: ExecutionStatus;
    performedBy?: ExecutionPerformer;
  }
): LearningSignal[] {
  const signals: LearningSignal[] = [];
  input.refs.forEach((ref, index) => {
    signals.push(
      ...detector.onFact(
        executionFact(input.at + index, {
          executionId: `${input.runId}-${index}`,
          skillRef: ref,
          runId: input.runId,
          inputSignature: `${input.signature}-${index}`,
          ...(input.worldChanged === undefined
            ? {}
            : { worldChanged: input.worldChanged }),
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.performedBy === undefined
            ? {}
            : { performedBy: input.performedBy }),
        }),
        context(input.at + index)
      )
    );
  });
  signals.push(
    ...detector.onFact(
      sessionFact(input.at + 100, input.runId),
      context(input.at + 100)
    )
  );
  return signals;
}

function failure(
  detector: LearningDetector,
  input: {
    executionId: string;
    at: number;
    ref?: SkillRef;
    errorCode?: string;
    status?: ExecutionStatus;
  }
): LearningSignal[] {
  return [
    ...detector.onFact(
      executionFact(input.at, {
        executionId: input.executionId,
        skillRef: input.ref ?? REF_A,
        runId: "run",
        status: input.status ?? "failed",
        worldChanged: false,
        errorCode: input.errorCode ?? "target_unreachable",
      }),
      context(input.at)
    ),
  ];
}

describe("learning detectors", () => {
  it("detects the same successful sequence three times with World evidence", () => {
    const detector = createRepeatedSuccessSequenceDetector();
    const signals = [
      ...feedRun(detector, {
        runId: "r1",
        at: 0,
        signature: "s",
        refs: [REF_A, REF_B],
      }),
      ...feedRun(detector, {
        runId: "r2",
        at: MINUTE,
        signature: "s",
        refs: [REF_A, REF_B],
      }),
      ...feedRun(detector, {
        runId: "r3",
        at: 2 * MINUTE,
        signature: "s",
        refs: [REF_A, REF_B],
      }),
    ];
    assert.equal(signals.length, 1);
    const signal = signals[0]!;
    assert.equal(signal.kind, "repeated_success_sequence");
    assert.equal(signal.severity, "notable");
    assert.equal(signal.facts.sequenceLength, 2);
    assert.equal(signal.facts.repetitions, 3);
    assert.equal(signal.facts.steps, "a -> b");
    assert.equal(signal.evidenceRefs.length, 6);
    assert.deepEqual(signal.relatedSkills, [REF_A, REF_B]);
  });

  it("keeps repeated steps in order when a long within-run sequence reaches the 200-character fact limit", () => {
    const detector = createRepeatedSuccessSequenceDetector();
    const refs = [REF_B, REF_B, { ...REF_A, skillId: "x".repeat(200) }];
    const signals = ["r1", "r2", "r3"].flatMap((runId, index) =>
      feedRun(detector, { runId, at: index * MINUTE, signature: "s", refs })
    );
    const threeStepRun = signals.find(entry => entry.facts.sequenceLength === 3);
    assert.equal(threeStepRun?.facts.steps, `b -> b -> ${"x".repeat(190)}`);
  });

  it("rejects repeated sequences without evidence or with failed steps", () => {
    const cases: {
      name: string;
      run: (detector: LearningDetector, runId: string, at: number) => LearningSignal[];
    }[] = [
      {
        name: "missing World change",
        run: (detector, runId, at) =>
          feedRun(detector, {
            runId,
            at,
            signature: "s",
            refs: [REF_A, REF_B],
            worldChanged: false,
          }),
      },
      {
        name: "failed step",
        run: (detector, runId, at) =>
          feedRun(detector, {
            runId,
            at,
            signature: "s",
            refs: [REF_A, REF_B],
            status: "failed",
          }),
      },
      {
        name: "one step",
        run: (detector, runId, at) =>
          feedRun(detector, {
            runId,
            at,
            signature: "s",
            refs: [REF_A],
          }),
      },
      {
        name: "seven steps",
        run: (detector, runId, at) =>
          feedRun(detector, {
            runId,
            at,
            signature: "s",
            refs: [REF_A, REF_B, REF_A, REF_B, REF_A, REF_B, REF_A],
          }),
      },
      {
        name: "standing order",
        run: (detector, runId, at) =>
          feedRun(detector, {
            runId,
            at,
            signature: "s",
            refs: [REF_A, REF_B],
            performedBy: "agent_standing_order",
          }),
      },
    ];
    for (const entry of cases) {
      const detector = createRepeatedSuccessSequenceDetector();
      const signals = [
        ...entry.run(detector, "r1", 0),
        ...entry.run(detector, "r2", MINUTE),
        ...entry.run(detector, "r3", 2 * MINUTE),
      ];
      assert.deepEqual(signals, [], entry.name);
    }

    const detector = createRepeatedSuccessSequenceDetector();
    const signals = [
      ...feedRun(detector, {
        runId: "r1",
        at: 0,
        signature: "one",
        refs: [REF_A, REF_B],
      }),
      ...feedRun(detector, {
        runId: "r2",
        at: MINUTE,
        signature: "two",
        refs: [REF_A, REF_B],
      }),
      ...feedRun(detector, {
        runId: "r3",
        at: 2 * MINUTE,
        signature: "three",
        refs: [REF_A, REF_B],
      }),
    ];
    assert.deepEqual(signals, []);
  });

  it("restores the repeated sequence window", () => {
    const first = createRepeatedSuccessSequenceDetector();
    feedRun(first, { runId: "r1", at: 0, signature: "s", refs: [REF_A, REF_B] });
    feedRun(first, {
      runId: "r2",
      at: MINUTE,
      signature: "s",
      refs: [REF_A, REF_B],
    });
    const second = createRepeatedSuccessSequenceDetector();
    second.restore!(first.snapshot!());
    const signals = feedRun(second, {
      runId: "r3",
      at: 2 * MINUTE,
      signature: "s",
      refs: [REF_A, REF_B],
    });
    assert.equal(signals.length, 1);
  });

  it("detects cross-run single-skill batching and multi-skill cycles across varying inputs", () => {
    // 1) Cross-run single-skill batching: 4 consecutive distinct runs within 5 min
    const batchDetector = createRepeatedSuccessSequenceDetector();
    const batchSignals: LearningSignal[] = [];
    for (let i = 1; i <= 4; i += 1) {
      batchSignals.push(
        ...feedRun(batchDetector, {
          runId: `batch-${i}`,
          at: i * 30_000,
          signature: `slot-${i}`,
          refs: [REF_A],
        })
      );
    }
    assert.equal(batchSignals.length, 1);
    assert.equal(batchSignals[0]!.kind, "repeated_success_sequence");
    assert.equal(batchSignals[0]!.facts.pattern, "single_skill_batch");
    assert.equal(batchSignals[0]!.facts.repetitions, 4);
    assert.equal(batchSignals[0]!.evidenceRefs.length, 4);

    // Negative: >5 min gap or failure breaks cross-run batching
    const spacedDetector = createRepeatedSuccessSequenceDetector();
    const spacedSignals: LearningSignal[] = [];
    for (let i = 1; i <= 4; i += 1) {
      spacedSignals.push(
        ...feedRun(spacedDetector, {
          runId: `spaced-${i}`,
          at: i * 3 * MINUTE,
          signature: `slot-${i}`,
          refs: [REF_A],
        })
      );
    }
    assert.deepEqual(spacedSignals, []);

    // 2) Cross-run 2-step multi-skill cycle across 6 distinct single-step runs with varying inputs
    const cycleDetector = createRepeatedSuccessSequenceDetector();
    const cycleSignals: LearningSignal[] = [];
    const sequence = [REF_A, REF_B, REF_A, REF_B, REF_A, REF_B];
    for (const [idx, ref] of sequence.entries()) {
      cycleSignals.push(
        ...feedRun(cycleDetector, {
          runId: `cycle-${idx + 1}`,
          at: idx * MINUTE,
          signature: `coord-${idx}`,
          refs: [ref],
        })
      );
    }
    assert.equal(cycleSignals.length, 1);
    assert.equal(cycleSignals[0]!.kind, "repeated_success_sequence");
    assert.equal(cycleSignals[0]!.facts.pattern, "cross_run_cycle");
    assert.equal(cycleSignals[0]!.facts.steps, "a -> b");
    assert.equal(cycleSignals[0]!.facts.sequenceLength, 2);
    assert.equal(cycleSignals[0]!.facts.repetitions, 3);
    assert.deepEqual(cycleSignals[0]!.relatedSkills, [REF_A, REF_B]);

    // 3) Snapshot/restore preserves cross-run history and accepts legacy snapshots without recentExecutions
    const partial = createRepeatedSuccessSequenceDetector();
    for (let i = 1; i <= 3; i += 1) {
      feedRun(partial, {
        runId: `p-${i}`,
        at: i * 20_000,
        signature: `sig-${i}`,
        refs: [REF_A],
      });
    }
    const restored = createRepeatedSuccessSequenceDetector();
    restored.restore!(partial.snapshot!());
    const afterRestore = feedRun(restored, {
      runId: "p-4",
      at: 4 * 20_000,
      signature: "sig-4",
      refs: [REF_A],
    });
    assert.equal(afterRestore.length, 1);

    const legacy = createRepeatedSuccessSequenceDetector();
    legacy.restore!({ runId: null, steps: [], broken: false, window: [] });
    assert.deepEqual(
      feedRun(legacy, { runId: "leg-1", at: 0, signature: "s", refs: [REF_A] }),
      []
    );

    // 3-step cross-run cycle: A, B, C repeated 3 times across 9 distinct runs.
    const cycle3 = createRepeatedSuccessSequenceDetector();
    const refC: SkillRef = {
      ...REF_A,
      skillId: "c",
      contentHash: `sha256:${"c".repeat(64)}`,
    };
    const cycle3Refs = [REF_A, REF_B, refC];
    let cycle3Signals: readonly LearningSignal[] = [];
    for (let i = 0; i < 9; i += 1) {
      cycle3Signals = feedRun(cycle3, {
        runId: `c3-${i}`,
        at: i * 10_000,
        signature: `sig-${i}`,
        refs: [cycle3Refs[i % 3]!],
      });
    }
    assert.equal(cycle3Signals.length, 1);
    assert.equal(cycle3Signals[0]!.facts.pattern, "cross_run_cycle");
    assert.equal(cycle3Signals[0]!.facts.sequenceLength, 3);
    assert.equal(cycle3Signals[0]!.facts.steps, "a -> b -> c");

    // Failed or worldChanged:false execution resets the cross-run streak.
    const resetDet = createRepeatedSuccessSequenceDetector();
    for (let i = 1; i <= 3; i += 1) {
      feedRun(resetDet, { runId: `rs-${i}`, at: i * 10_000, signature: `s-${i}`, refs: [REF_A] });
    }
    resetDet.onFact(
      executionFact(40_000, {
        executionId: "rs-noop",
        runId: "rs-4",
        skillRef: REF_A,
        inputSignature: "s-4",
        worldChanged: false,
      }),
      context(40_000)
    );
    assert.deepEqual(
      feedRun(resetDet, { runId: "rs-5", at: 50_000, signature: "s-5", refs: [REF_A] }),
      []
    );

    // Multi-step within-run executions do not trigger cross_run_cycle (distinct runIds check).
    const sameRunDet = createRepeatedSuccessSequenceDetector();
    let multiStepSignals: readonly LearningSignal[] = [];
    for (let r = 1; r <= 3; r += 1) {
      multiStepSignals = feedRun(sameRunDet, {
        runId: `mr-${r}`,
        at: r * 10_000,
        signature: `var-${r}`,
        refs: [REF_A, REF_B],
      });
    }
    assert.equal(
      multiStepSignals.some((s) => s.facts.pattern === "cross_run_cycle"),
      false
    );

    // 4) Within-run single-skill batching (4 calls in one run) + unrelated read-only skip
    const inRunBatch = createRepeatedSuccessSequenceDetector();
    const refRead: SkillRef = {
      ...REF_A,
      skillId: "inspect",
      contentHash: `sha256:${"r".repeat(64)}`,
    };
    const inRunSignals: LearningSignal[] = [];
    for (let i = 1; i <= 4; i += 1) {
      inRunSignals.push(
        ...inRunBatch.onFact(
          executionFact(i * 10_000, {
            executionId: `ir-${i}`,
            runId: "single-run",
            skillRef: REF_A,
            inputSignature: `slot-${i}`,
            worldChanged: true,
          }),
          context(i * 10_000)
        )
      );
      if (i === 2) {
        inRunSignals.push(
          ...inRunBatch.onFact(
            executionFact(i * 10_000 + 500, {
              executionId: "ir-inspect",
              runId: "single-run",
              skillRef: refRead,
              inputSignature: "box-1",
              worldChanged: false,
            }),
            context(i * 10_000 + 500)
          )
        );
      }
    }
    assert.equal(inRunSignals.length, 1);
    assert.equal(inRunSignals[0]!.facts.pattern, "single_skill_batch");
    assert.equal(inRunSignals[0]!.facts.repetitions, 4);

    // 5) Mixed/within-run 2-step structural cycle repeated 4 times across varying inputs
    const structDet = createRepeatedSuccessSequenceDetector();
    let structSignals: readonly LearningSignal[] = [];
    for (let r = 1; r <= 4; r += 1) {
      structSignals = feedRun(structDet, {
        runId: `sr-${r}`,
        at: r * 10_000,
        signature: `coord-${r}`,
        refs: [REF_A, REF_B],
      });
    }
    const structuralCycle = structSignals.find((s) => s.facts.pattern === "structural_cycle");
    assert.equal(structuralCycle?.facts.steps, "a -> b");

    // Invalid recentExecutions snapshot fails closed on restore.
    const badRestore = createRepeatedSuccessSequenceDetector();
    assert.throws(() =>
      badRestore.restore!({
        runId: null,
        steps: [],
        broken: false,
        window: [],
        recentExecutions: "not-an-array",
      })
    );
    assert.throws(() =>
      badRestore.restore!({
        runId: null,
        steps: [],
        broken: false,
        window: [],
        recentExecutions: [
          { skillRef: REF_A, skillKey: "k", executionId: "", runId: "r1", at: 1 },
        ],
      })
    );

    // Restoring oversized recentExecutions clamps to bounded history.
    const bounded = createRepeatedSuccessSequenceDetector();
    bounded.restore!({
      runId: null,
      steps: [],
      broken: false,
      window: [],
      recentExecutions: Array.from({ length: 100 }, (_, i) => ({
        skillRef: REF_A,
        skillKey: "game.alpha/a@1.0.0",
        executionId: `e-${i}`,
        runId: `r-${i}`,
        at: i * 1_000,
      })),
    });
    const snap = bounded.snapshot!() as { recentExecutions: unknown[] };
    assert.ok(snap.recentExecutions.length <= 24);
  });

  it("detects recurring failures and excludes cancelled or invalid inputs", () => {
    const detector = createRecurringFailureDetector();
    assert.deepEqual(failure(detector, { executionId: "e1", at: 0 }), []);
    assert.deepEqual(
      failure(detector, { executionId: "e2", at: MINUTE }),
      []
    );
    const signals = failure(detector, {
      executionId: "e3",
      at: 2 * MINUTE,
    });
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.kind, "recurring_failure");
    assert.equal(signals[0]!.facts.occurrences, 3);
    assert.equal(signals[0]!.relatedSkills?.[0]?.skillId, "a");

    const ignored = createRecurringFailureDetector();
    for (let index = 0; index < 3; index += 1) {
      assert.deepEqual(
        failure(ignored, {
          executionId: `c${index}`,
          at: index * MINUTE,
          status: "cancelled",
        }),
        []
      );
      assert.deepEqual(
        failure(ignored, {
          executionId: `i${index}`,
          at: index * MINUTE,
          errorCode: "invalid_arguments",
        }),
        []
      );
    }

    const differentCodes = createRecurringFailureDetector();
    failure(differentCodes, { executionId: "x1", at: 0, errorCode: "x" });
    failure(differentCodes, { executionId: "x2", at: 1, errorCode: "x" });
    assert.deepEqual(
      failure(differentCodes, {
        executionId: "y1",
        at: 2,
        errorCode: "y",
      }),
      []
    );

    const outside = createRecurringFailureDetector();
    failure(outside, { executionId: "o1", at: 0 });
    failure(outside, { executionId: "o2", at: 10 * MINUTE });
    assert.deepEqual(
      failure(outside, {
        executionId: "o3",
        at: LEARNING_WINDOW_MS + MINUTE,
      }),
      []
    );
  });

  it("restores recurring failure windows", () => {
    const first = createRecurringFailureDetector();
    failure(first, { executionId: "e1", at: 0 });
    failure(first, { executionId: "e2", at: MINUTE });
    const second = createRecurringFailureDetector();
    second.restore!(first.snapshot!());
    assert.equal(
      failure(second, { executionId: "e3", at: 2 * MINUTE }).length,
      1
    );
  });

  it("reports confirmed interruptions for the same event and pinned skill across orders in one session", () => {
    const registration = createGenericLearningDetectorRegistrations().find(entry => entry.id === "repeated-preemption");
    assert.ok(registration);
    const detector = registration.create("s");
    assert.deepEqual(detector.subscribes, ["session"]);
    assert.deepEqual(preemption(detector, 0, { cancelledExecutionIds: ["first", "second"] }), []);
    assert.deepEqual(preemption(detector, 1, { eventType: "state.other" }), []);
    assert.deepEqual(preemption(detector, 2, { skill: { ...REF_A, contentHash: "updated" } }), []);
    assert.deepEqual(preemption(registration.create("another"), 3), []);
    assert.deepEqual(preemption(detector, 4), []);
    const wallAt = START + 24 * 60 * MINUTE;
    assert.deepEqual(preemption(detector, 5, {
      orderId: "order-b", triggeredEventId: "latest-event", cancelledExecutionIds: ["latest"],
    }, wallAt), [{
      kind: "repeated_preemption", key: "preemption:state.changed:n/a@1#ha", severity: "notable",
      facts: { eventType: "state.changed", reflexSkillId: "a", preemptions: 3, cancelledExecutions: 4, lastOrderId: "order-b" },
      evidenceRefs: [
        { type: "event", eventId: "latest-event" }, { type: "execution", executionId: "latest" },
        { type: "execution", executionId: "exec-4" },
      ],
      relatedSkills: [REF_A], source: "generic_detector", observedAt: "2026-11-21T00:00:00.000Z",
    }]);
    assert.deepEqual(preemption(detector, 15 * MINUTE + 4, {}, wallAt + 15 * MINUTE), [],
      "the second interruption is exactly one window old");
  });

  it("restores the online window, cancellation totals and newest evidence across a burst", () => {
    const original = createRepeatedPreemptionDetector({ windowMs: 100 });
    preemption(original, 0, { cancelledExecutionIds: ["old"] });
    for (let index = 1; index <= 70; index++) {
      preemption(original, 10, { cancelledExecutionIds: [`a${index}`, `b${index}`] });
    }
    const restored = createRepeatedPreemptionDetector({ windowMs: 100 });
    restored.restore!(JSON.parse(JSON.stringify(original.snapshot!())));
    const [signal] = preemption(restored, 100, { cancelledExecutionIds: ["latest", "latest"] });
    assert.deepEqual(signal?.facts, {
      eventType: "state.changed", reflexSkillId: "a", preemptions: 71, cancelledExecutions: 141, lastOrderId: "order-a",
    });
    assert.deepEqual(signal.evidenceRefs, [
      { type: "execution", executionId: "latest" }, { type: "execution", executionId: "b70" },
      { type: "execution", executionId: "a70" },
    ]);
    assert.deepEqual(preemption(restored, 110), [], "all 70 simultaneous interruptions expire together");
  });

  it("ignores unrelated and malformed preemption facts without advancing the window", () => {
    const detector = createRepeatedPreemptionDetector();
    const valid = {
      kind: "reflex_preemption", orderId: "order-a", eventType: "state.changed", skill: REF_A, cancelledExecutionIds: ["c"],
    };
    preemption(detector, 0);
    preemption(detector, 1);
    assert.deepEqual(detector.onFact({ source: "execution", at: 2, data: valid }, context(2)), []);
    for (const [label, data] of [
      ["non-record", null], ["other session fact", { kind: "run_finished", runId: "r" }],
      ["empty order", { ...valid, orderId: "" }], ["missing event type", { ...valid, eventType: null }],
      ["unversioned skill", { ...valid, skill: { skillId: "a" } }],
      ["empty event id", { ...valid, triggeredEventId: "" }],
      ["missing cancellations", { ...valid, cancelledExecutionIds: undefined }],
      ["zero cancellations", { ...valid, cancelledExecutionIds: [] }],
      ["absent execution id", { ...valid, cancelledExecutionIds: Array<string>(1) }],
      ["invalid execution id", { ...valid, cancelledExecutionIds: ["c", 1] }],
    ] as const) {
      assert.deepEqual(detector.onFact({ source: "session", at: 2, data }, context(2)), [], label);
    }
    const [signal] = preemption(detector, 3, { triggeredEventId: "event", cancelledExecutionIds: ["a", "b", "c", "d"] });
    assert.equal(signal.facts.preemptions, 3);
    assert.equal(signal.facts.cancelledExecutions, 6);
    assert.deepEqual(signal.evidenceRefs, [
      { type: "event", eventId: "event" }, { type: "execution", executionId: "d" }, { type: "execution", executionId: "c" },
    ]);
  });

  it("evicts the least recently observed preemption keys at capacity and expires keys on online time", () => {
    const detector = createRepeatedPreemptionDetector();
    preemption(detector, 0, { eventType: "oldest" });
    preemption(detector, 1, { eventType: "retained" });
    for (let index = 0; index < MAX_TRACKED_KEYS - 2; index++) {
      preemption(detector, index + 2, { eventType: `new-${index}` });
    }
    const fullAt = MAX_TRACKED_KEYS;
    preemption(detector, fullAt, { eventType: "retained" });
    preemption(detector, fullAt + 1, { eventType: "extra" });
    assert.equal(preemption(detector, fullAt + 2, { eventType: "retained" })[0]?.facts.preemptions, 3);
    assert.deepEqual(preemption(detector, fullAt + 3, { eventType: "oldest" }), []);
    assert.deepEqual(preemption(detector, fullAt + 4, { eventType: "oldest" }), [], "oldest history was evicted");
    preemption(detector, 15 * MINUTE + fullAt + 4);
    assert.equal((detector.snapshot!() as { entries: unknown[] }).entries.length, 1);
  });

  it("rejects corrupt preemption snapshots without replacing valid history", () => {
    const detector = createRepeatedPreemptionDetector();
    const counts = [{ at: 0, starts: 1, cancelled: 1 }];
    const entry = { eventType: "state.changed", skill: REF_A, counts, evidenceRefs: [{ type: "event", eventId: "e" }, { type: "execution", executionId: "c" }] };
    detector.restore!({ entries: [entry] });
    for (const [label, snapshot] of [
      ["missing snapshot", null], ["missing entries", {}], ["invalid entry", { entries: [null] }],
      ["repeated key", { entries: [entry, entry] }],
      ...Object.entries({
        "missing event type": { eventType: "" }, "invalid skill": { skill: { skillId: "a" } },
        "missing counts": { counts: null }, "empty window": { counts: [] }, "malformed sample": { counts: [null] },
        "absent sample": { counts: Array<unknown>(1) },
        "negative online time": { counts: [{ ...counts[0], at: -1 }] },
        "unordered samples": { counts: [...counts, ...counts] },
        "invalid preemptions": { counts: [{ ...counts[0], starts: 0.5 }] },
        "fewer cancellations than preemptions": { counts: [{ at: 0, starts: 2, cancelled: 1 }] },
        "missing evidence": { evidenceRefs: null }, "empty evidence": { evidenceRefs: [] },
        "absent evidence ref": { evidenceRefs: Array<unknown>(1) },
        "too many refs": { evidenceRefs: [...entry.evidenceRefs, ...entry.evidenceRefs] },
        "malformed ref": { evidenceRefs: [null] }, "wrong ref type": { evidenceRefs: [{ type: "world_revision", revision: "r" }] },
        "empty execution ref": { evidenceRefs: [{ type: "execution", executionId: "" }] },
        "empty event ref": { evidenceRefs: [{ type: "event", eventId: "" }] },
      }).map(([label, change]) => [label, { entries: [{ ...entry, ...change }] }] as const),
    ] as const) {
      assert.throws(() => detector.restore!(snapshot), /preemption/, label);
    }
    assert.deepEqual(preemption(detector, 1), []);
    assert.equal(preemption(detector, 2)[0]?.facts.preemptions, 3);
    for (const windowMs of [0, 0.5, Number.POSITIVE_INFINITY]) {
      assert.throws(() => createRepeatedPreemptionDetector({ windowMs }), /windowMs/);
    }
  });

  it("emits effect_reverted starting with the third execution-correlated revert", () => {
    const detector = createEffectRevertedDetector();
    const uncorrelated = createEffectRevertedDetector();
    for (const [revert, expected] of [[1, []], [2, []], [3, [3]], [4, [4]]] as const) {
      const at = 2 * revert * MINUTE;
      const label = `revert ${revert}`;
      assert.deepEqual(changeProperty(detector, at, 1, 2, { executionId: `e${revert}` }), [], label);
      const signals = changeProperty(detector, at + MINUTE, 2, 1);
      assert.deepEqual(signals.map(signal => signal.facts.reverts), expected, label);
      assert.deepEqual(changeProperty(uncorrelated, at, 1, 2), [], label);
      assert.deepEqual(changeProperty(uncorrelated, at + MINUTE, 2, 1), [], `uncorrelated ${label}`);
    }
  });

  it("correlates only recent forward executions and counts reverts within the online window", () => {
    for (const [label, firstReturn, lastReturn, reverseExecution, expected] of [
      ["unattributed return", 1, 5, undefined, 1],
      ["return during another execution", MINUTE, MINUTE + 4, "second", 1],
      ["oldest revert just inside window", 1, LEARNING_WINDOW_MS, "second", 1],
      ["oldest revert expired", 1, LEARNING_WINDOW_MS + 1, "second", 0],
      ["forward execution expired", LEARNING_WINDOW_MS, LEARNING_WINDOW_MS + 4, "second", 0],
    ] as const) {
      const detector = createEffectRevertedDetector();
      changeProperty(detector, 0, 1, 2, { executionId: "seed-1" });
      changeProperty(detector, firstReturn, 2, 1);
      changeProperty(detector, lastReturn - 3, 1, 2, { executionId: "seed-2" });
      changeProperty(detector, lastReturn - 2, 2, 1);
      changeProperty(detector, lastReturn - 1, 1, 2, { executionId: "first", revision: "r1", skillRef: REF_A });
      const signals = changeProperty(detector, lastReturn, 2, 1, {
        revision: "r2",
        ...(reverseExecution ? { executionId: reverseExecution, skillRef: REF_B } : {}),
      });
      assert.equal(signals.length, expected, label);
      if (expected) {
        const [signal] = signals;
        assert.ok(signal, label);
        assert.equal(signal.kind, "effect_reverted", label);
        assert.equal(signal.severity, "notable", label);
        assert.deepEqual(signal.relatedSkills, [REF_A], label);
        assert.deepEqual(signal.facts, { subject: "asset", property: "quantity", reverts: 3 }, label);
        assert.ok(signal.evidenceRefs.some(ref => ref.type === "execution" && ref.executionId === "seed-1"), label);
        assert.ok(signal.evidenceRefs.some(ref => ref.type === "execution" && ref.executionId === "first"), label);
        assert.ok(signal.evidenceRefs.some(ref => ref.type === "world_revision" && ref.revision === "r2"), label);
      }
    }
  });

  it("restores reverted windows", () => {
    const first = createEffectRevertedDetector();
    changeProperty(first, 0, 1, 2, { executionId: "e1" });
    changeProperty(first, MINUTE, 2, 1);
    changeProperty(first, 2 * MINUTE, 1, 2, { executionId: "e2" });
    changeProperty(first, 3 * MINUTE, 2, 1);
    changeProperty(first, 4 * MINUTE, 1, 2, { executionId: "e3" });
    const second = createEffectRevertedDetector();
    second.restore!(first.snapshot!());
    assert.equal(changeProperty(second, 5 * MINUTE, 2, 1)[0]?.facts.reverts, 3);
  });

  it("detects alternating skill thrash once per Run and pair", () => {
    const detector = createSkillThrashDetector();
    const step = (index: number, ref: SkillRef): readonly LearningSignal[] =>
      detector.onFact(
        executionFact(index, {
          executionId: `e${index}`,
          skillRef: ref,
          runId: "r",
        }),
        context(index)
      );
    assert.deepEqual(step(0, REF_A), []);
    assert.deepEqual(step(1, REF_B), []);
    assert.deepEqual(step(2, REF_A), []);
    const signals = step(3, REF_B);
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.kind, "skill_thrash");
    assert.equal(signals[0]!.facts.transitions, 3);
    assert.deepEqual(step(4, REF_A), []);
    assert.deepEqual(step(5, REF_B), []);

    const notAlternating = createSkillThrashDetector();
    const step2 = (index: number, ref: SkillRef): readonly LearningSignal[] =>
      notAlternating.onFact(
        executionFact(index, {
          executionId: `e${index}`,
          skillRef: ref,
          runId: "r",
        }),
        context(index)
      );
    step2(0, REF_A);
    step2(1, REF_B);
    step2(2, REF_A);
    assert.deepEqual(step2(3, REF_A), []);

    const failed = createSkillThrashDetector();
    const failedStep = (index: number, ref: SkillRef): readonly LearningSignal[] =>
      failed.onFact(
        executionFact(index, {
          executionId: `f${index}`,
          skillRef: ref,
          runId: "r",
          status: "failed",
          worldChanged: false,
        }),
        context(index)
      );
    failedStep(0, REF_A);
    failedStep(1, REF_B);
    failedStep(2, REF_A);
    assert.equal(failedStep(3, REF_B).length, 1);

    const cancelled = createSkillThrashDetector();
    const cancelledStep = (
      index: number,
      ref: SkillRef
    ): readonly LearningSignal[] =>
      cancelled.onFact(
        executionFact(index, {
          executionId: `c${index}`,
          skillRef: ref,
          runId: "r",
          status: "cancelled",
        }),
        context(index)
      );
    cancelledStep(0, REF_A);
    cancelledStep(1, REF_B);
    cancelledStep(2, REF_A);
    assert.deepEqual(cancelledStep(3, REF_B), []);
  });

  it("restores thrash state", () => {
    const first = createSkillThrashDetector();
    for (const [index, ref] of [REF_A, REF_B, REF_A].entries()) {
      first.onFact(
        executionFact(index, {
          executionId: `e${index}`,
          skillRef: ref,
          runId: "r",
        }),
        context(index)
      );
    }
    const second = createSkillThrashDetector();
    second.restore!(first.snapshot!());
    assert.equal(
      second.onFact(
        executionFact(3, {
          executionId: "e3",
          skillRef: REF_B,
          runId: "r",
        }),
        context(3)
      ).length,
      1
    );
  });

  it("reports declared severe setbacks immediately", () => {
    const declarations: SetbackDeclaration[] = [
      {
        eventType: "player.died",
        category: "setback",
        severity: "severe",
        factFields: ["cause", "dimension"],
      },
      {
        eventType: "health.changed",
        category: "setback",
        severity: "notable",
        magnitudeField: "healthLost",
        factFields: ["source"],
      },
    ];
    const detector = createSetbackDetector({ declarations });
    const signals = detector.onFact(
      eventFact(0, {
        eventId: "e1",
        type: "player.died",
        fields: { cause: "fall", dimension: "overworld", extra: "ignored" },
      }),
      context(0)
    );
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.severity, "severe");
    assert.equal(signals[0]!.source, "adapter_declared");
    assert.deepEqual(signals[0]!.facts, {
      eventType: "player.died",
      cause: "fall",
      dimension: "overworld",
    });
    assert.deepEqual(signals[0]!.evidenceRefs, [
      { type: "event", eventId: "e1" },
    ]);
  });

  it("uses the pain meter for notable setbacks", () => {
    const declarations: SetbackDeclaration[] = [
      {
        eventType: "health.changed",
        category: "setback",
        severity: "notable",
        magnitudeField: "healthLost",
        factFields: ["source"],
      },
    ];
    const detector = createSetbackDetector({ declarations });
    const feed = (at: number, healthLost: unknown): readonly LearningSignal[] =>
      detector.onFact(
        eventFact(at, {
          eventId: `e${at}`,
          type: "health.changed",
          fields: { healthLost, source: "mob" },
        }),
        context(at)
      );
    for (let index = 0; index < 4; index += 1) {
      assert.deepEqual(feed(index, 10), []);
    }
    const spike = feed(4, 100);
    assert.equal(spike.length, 1);
    assert.equal(spike[0]!.severity, "notable");
    assert.equal(spike[0]!.facts.magnitude, 100);
    assert.equal(spike[0]!.facts.source, "mob");
    assert.ok((spike[0]!.facts.baseline as number) > 0);

    const flat = createSetbackDetector({ declarations });
    const feedFlat = (at: number, healthLost: unknown): readonly LearningSignal[] =>
      flat.onFact(
        eventFact(at, {
          eventId: `f${at}`,
          type: "health.changed",
          fields: { healthLost },
        }),
        context(at)
      );
    for (let index = 0; index < 4; index += 1) {
      feedFlat(index, 10);
    }
    assert.deepEqual(feedFlat(4, 11), []);
    assert.deepEqual(feedFlat(5, "not-a-number"), []);

    // A notable declaration without a magnitude cannot feed the pain meter;
    // F3a-T5 rejects it at install time.
    const withoutMagnitude = createSetbackDetector({
      declarations: [
        {
          eventType: "hunger.high",
          category: "setback",
          severity: "notable",
        },
      ],
    });
    assert.deepEqual(
      withoutMagnitude.onFact(
        eventFact(0, {
          eventId: "h1",
          type: "hunger.high",
          fields: {},
        }),
        context(0)
      ),
      []
    );
  });

  it("ignores undeclared or malformed events", () => {
    const detector = createSetbackDetector({
      declarations: [
        {
          eventType: "player.died",
          category: "setback",
          severity: "severe",
        },
      ],
    });
    assert.deepEqual(
      detector.onFact(
        eventFact(0, { eventId: "e1", type: "unknown", fields: {} }),
        context(0)
      ),
      []
    );
    assert.deepEqual(
      detector.onFact(
        { source: "event", at: 0, data: null },
        context(0)
      ),
      []
    );
    assert.deepEqual(
      detector.onFact(
        { source: "event", at: 0, data: { eventId: "e", type: "player.died" } },
        context(0)
      ),
      []
    );
  });

  it("restores setback pain baselines", () => {
    const declarations: SetbackDeclaration[] = [
      {
        eventType: "health.changed",
        category: "setback",
        severity: "notable",
        magnitudeField: "healthLost",
      },
    ];
    const first = createSetbackDetector({ declarations });
    for (let index = 0; index < 4; index += 1) {
      first.onFact(
        eventFact(index, {
          eventId: `e${index}`,
          type: "health.changed",
          fields: { healthLost: 10 },
        }),
        context(index)
      );
    }
    const second = createSetbackDetector({ declarations });
    second.restore!(first.snapshot!());
    assert.equal(
      second.onFact(
        eventFact(4, {
          eventId: "e4",
          type: "health.changed",
          fields: { healthLost: 100 },
        }),
        context(4)
      ).length,
      1
    );
  });

  it("ignores malformed execution and world facts", () => {
    const valid = {
      executionId: "e",
      skillRef: REF_A,
      runId: "r",
      inputSignature: "s",
      status: "completed",
      performedBy: "agent_tool",
      worldChanged: true,
    };
    const malformed: LearningFact[] = [
      { source: "world_ingest", at: 0, data: null },
      { source: "execution", at: 0, data: null },
      { source: "execution", at: 0, data: { ...valid, performedBy: "bad" } },
      { source: "execution", at: 0, data: { ...valid, errorCode: 1 } },
      { source: "execution", at: 0, data: { ...valid, skillRef: {} } },
      { source: "execution", at: 0, data: { ...valid, status: "unknown" } },
      { source: "execution", at: 0, data: { ...valid, inputSignature: "" } },
      { source: "session", at: 0, data: null },
      { source: "session", at: 0, data: { kind: "other" } },
    ];
    const detectors = [
      createRepeatedSuccessSequenceDetector(),
      createRecurringFailureDetector(),
      createSkillThrashDetector(),
    ];
    for (const detector of detectors) {
      for (const fact of malformed) {
        assert.deepEqual(detector.onFact(fact, context(0)), [], detector.id);
      }
    }

    const effect = createEffectRevertedDetector();
    assert.deepEqual(
      effect.onFact({ source: "execution", at: 0, data: null }, context(0)),
      []
    );
    assert.deepEqual(
      effect.onFact({ source: "world_ingest", at: 0, data: null }, context(0)),
      []
    );
    assert.deepEqual(
      effect.onFact(
        worldFact(0, {
          subjectKey: 1 as never,
          propertyKey: "p",
          previousValue: 0,
          value: 1,
        }),
        context(0)
      ),
      []
    );
    assert.deepEqual(
      effect.onFact(
        worldFact(0, {
          subjectKey: "s",
          propertyKey: "p",
          previousValue: 0,
          value: 1,
          executionId: 1 as never,
        }),
        context(0)
      ),
      []
    );
    assert.deepEqual(
      effect.onFact(
        worldFact(0, {
          subjectKey: "s",
          propertyKey: "p",
          previousValue: 0,
          value: 1,
          revision: 1 as never,
        }),
        context(0)
      ),
      []
    );

    const setback = createSetbackDetector({
      declarations: [
        { eventType: "player.died", category: "setback", severity: "severe" },
      ],
    });
    for (const data of [
      null,
      { eventId: 1, type: "player.died", fields: {} },
      { eventId: "e", type: 1, fields: {} },
      { eventId: "e", type: "player.died", fields: "no" },
    ]) {
      assert.deepEqual(
        setback.onFact({ source: "event", at: 0, data }, context(0)),
        []
      );
    }
  });

  it("prunes old successful sequences and closes a run when the next starts", () => {
    const detector = createRepeatedSuccessSequenceDetector();
    feedRun(detector, {
      runId: "r1",
      at: 0,
      signature: "s",
      refs: [REF_A, REF_B],
    });
    feedRun(detector, {
      runId: "r2",
      at: 20 * MINUTE,
      signature: "s",
      refs: [REF_A, REF_B],
    });
    const signals = feedRun(detector, {
      runId: "r3",
      at: 41 * MINUTE,
      signature: "s",
      refs: [REF_A, REF_B],
    });
    assert.deepEqual(signals, []);

    const boundary = createRepeatedSuccessSequenceDetector();
    boundary.onFact(
      executionFact(0, { executionId: "a0", skillRef: REF_A, runId: "r1" }),
      context(0)
    );
    boundary.onFact(
      executionFact(1, { executionId: "a1", skillRef: REF_B, runId: "r1" }),
      context(1)
    );
    boundary.onFact(
      executionFact(2, { executionId: "b0", skillRef: REF_A, runId: "r2" }),
      context(2)
    );
    boundary.onFact(
      executionFact(3, { executionId: "b1", skillRef: REF_B, runId: "r2" }),
      context(3)
    );
    assert.deepEqual(boundary.onFact(sessionFact(4, "r2"), context(4)), []);

    const brokenStart = createRepeatedSuccessSequenceDetector();
    brokenStart.onFact(
      executionFact(0, { executionId: "c0", skillRef: REF_A, runId: "r1" }),
      context(0)
    );
    brokenStart.onFact(
      executionFact(1, { executionId: "c1", skillRef: REF_B, runId: "r1" }),
      context(1)
    );
    assert.deepEqual(
      brokenStart.onFact(
        executionFact(2, {
          executionId: "c2",
          skillRef: REF_A,
          runId: "r2",
          status: "failed",
          worldChanged: false,
        }),
        context(2)
      ),
      []
    );
    assert.deepEqual(
      brokenStart.onFact(sessionFact(3, "r2"), context(3)),
      []
    );
  });

  it("bounds fact fields and unique Skills", () => {
    const declaration: SetbackDeclaration = {
      eventType: "player.died",
      category: "setback",
      severity: "severe",
      factFields: [
        "cause",
        "flag",
        "count",
        ...Array.from({ length: 20 }, (_, index) => `field${index}`),
      ],
    };
    const detector = createSetbackDetector({ declarations: [declaration] });
    const signals = detector.onFact(
      eventFact(0, {
        eventId: "e",
        type: "player.died",
        fields: {
          cause: "x".repeat(300),
          flag: true,
          count: 5,
          ...Object.fromEntries(
            Array.from({ length: 20 }, (_, index) => [`field${index}`, index])
          ),
        },
      }),
      context(0)
    );
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.facts.cause, "x".repeat(200));
    assert.equal(signals[0]!.facts.flag, true);
    assert.equal(signals[0]!.facts.count, 5);
    assert.ok(Object.keys(signals[0]!.facts).length <= 16);

    const refs = [
      REF_A,
      REF_B,
      { ...REF_A, skillId: "c" },
      { ...REF_A, skillId: "d" },
    ];
    const repeated = createRepeatedSuccessSequenceDetector();
    for (const runId of ["r1", "r2", "r3"]) {
      refs.forEach((ref, index) => {
        repeated.onFact(
          executionFact(index, {
            executionId: `${runId}-${index}`,
            skillRef: ref,
            runId,
          }),
          context(index)
        );
      });
    }
    const final = repeated.onFact(sessionFact(4, "r3"), context(4));
    assert.equal(final.length, 1);
    assert.equal(final[0]!.relatedSkills?.length, 3);
  });

  it("rejects malformed detector snapshot entries", () => {
    const repeated = createRepeatedSuccessSequenceDetector();
    assert.throws(
      () =>
        repeated.restore!({
          runId: "r",
          steps: [{ skillRef: {}, inputSignature: "s", executionId: "e" }],
          broken: false,
          window: [],
        }),
      Error
    );
    assert.throws(
      () =>
        repeated.restore!({
          runId: null,
          steps: [],
          broken: false,
          window: [
            { signature: "s", at: 0, executionIds: [], skills: [{}] },
          ],
        }),
      Error
    );
    assert.throws(
      () => repeated.restore!({ runId: 1, steps: [], window: [] }),
      Error
    );
    assert.throws(
      () =>
        repeated.restore!({
          runId: null,
          steps: [{ skillRef: REF_A, inputSignature: 1, executionId: "e" }],
          window: [],
        }),
      Error
    );
    assert.throws(
      () =>
        repeated.restore!({
          runId: null,
          steps: [],
          broken: false,
          window: [
            { signature: "s", at: 0, executionIds: [1], skills: [] },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        repeated.restore!({
          runId: null,
          steps: [],
          broken: false,
          window: [
            { signature: 1, at: 0, executionIds: [], skills: [] },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        repeated.restore!({
          runId: null,
          steps: [],
          broken: false,
          window: [
            { signature: "s", at: "x", executionIds: [], skills: [] },
          ],
        }),
      Error
    );
    const recurring = createRecurringFailureDetector();
    assert.throws(() => recurring.restore!({ entries: [null] }), Error);
    assert.throws(
      () =>
        recurring.restore!({
          entries: [
            { key: "k", skillRef: {}, errorCode: "e", ats: [], executionIds: [] },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        recurring.restore!({
          entries: [
            {
              key: "k",
              skillRef: REF_A,
              errorCode: 1,
              ats: [],
              executionIds: [],
            },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        recurring.restore!({
          entries: [
            {
              key: "k",
              skillRef: REF_A,
              errorCode: "e",
              ats: ["bad"],
              executionIds: [],
            },
          ],
        }),
      Error
    );
    const effect = createEffectRevertedDetector();
    assert.throws(() => effect.restore!({ entries: [null] }), Error);
    assert.throws(
      () =>
        effect.restore!({
          entries: [
            {
              key: "k",
              values: [{ value: 1, at: "bad" }],
              reverts: [],
              executionIds: [],
              revisions: [],
            },
          ],
        }),
      Error
    );
    const thrash = createSkillThrashDetector();
    assert.throws(() => thrash.restore!({ runs: [null] }), Error);
    assert.throws(
      () =>
        thrash.restore!({
          runs: [
            {
              key: "r",
              steps: [{ skillRef: {}, executionId: "e" }],
              emitted: [],
              lastAt: 0,
            },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        thrash.restore!({
          runs: [{ key: "r", steps: [], emitted: [], lastAt: "bad" }],
        }),
      Error
    );
    assert.throws(
      () =>
        thrash.restore!({
          runs: [{ key: "r", steps: [], emitted: [1], lastAt: 0 }],
        }),
      Error
    );
    assert.throws(
      () =>
        thrash.restore!({
          runs: [{ key: "r", steps: [null], emitted: [], lastAt: 0 }],
        }),
      Error
    );
    assert.throws(
      () =>
        effect.restore!({
          entries: [
            {
              key: "k",
              values: [{ value: 1, at: 0, executionId: 1 }],
              reverts: [],
              executionIds: [],
              revisions: [],
            },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        effect.restore!({
          entries: [
            {
              key: "k",
              values: [{ value: 1, at: "bad", executionId: "e" }],
              reverts: [],
              executionIds: [],
              revisions: [],
            },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        effect.restore!({
          entries: [
            {
              key: "k",
              values: [null],
              reverts: [],
              executionIds: [],
              revisions: [],
            },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        effect.restore!({
          entries: [
            {
              key: "k",
              values: null,
              reverts: [],
              executionIds: [],
              revisions: [],
            },
          ],
        }),
      Error
    );
    assert.throws(
      () =>
        effect.restore!({
          entries: [
            {
              key: "k",
              values: [],
              reverts: ["bad"],
              executionIds: [],
              revisions: [],
            },
          ],
        }),
      Error
    );
    const setback = createSetbackDetector({ declarations: [] });
    assert.throws(() => setback.restore!({ entries: [null] }), Error);
    assert.throws(
      () =>
        setback.restore!({
          entries: [{ key: "k", count: -1, mean: 0, variance: 0 }],
        }),
      Error
    );
    assert.throws(
      () =>
        setback.restore!({
          entries: [{ key: "k", count: 0, mean: "x", variance: 0 }],
        }),
      Error
    );
    assert.throws(
      () =>
        setback.restore!({
          entries: [{ key: "k", count: 0, mean: 0, variance: -1 }],
        }),
      Error
    );
  });

  it("bounds strings and derived setback facts", () => {
    const long = "x".repeat(300);
    const recurring = createRecurringFailureDetector();
    let recurringSignal: readonly LearningSignal[] = [];
    for (let index = 0; index < 3; index += 1) {
      recurringSignal = failure(recurring, {
        executionId: `e${index}`,
        at: index,
        errorCode: long,
      });
    }
    assert.equal(recurringSignal[0]!.facts.errorCode, long.slice(0, 200));

    const thrash = createSkillThrashDetector();
    let thrashSignal: readonly LearningSignal[] = [];
    for (const [index, ref] of [REF_A, REF_B, REF_A, REF_B].entries()) {
      thrashSignal = thrash.onFact(
        executionFact(index, {
          executionId: `t${index}`,
          skillRef: ref,
          runId: long,
        }),
        context(index)
      );
    }
    assert.equal(thrashSignal[0]!.facts.run, long.slice(0, 200));

    const effect = createEffectRevertedDetector();
    const effectSignal = [0, 2, 4].flatMap(at => {
      changeProperty(effect, at, 1, 2, { subjectKey: long, executionId: `e${at}` });
      return changeProperty(effect, at + 1, 2, 1, { subjectKey: long });
    });
    assert.equal(effectSignal[0]!.facts.subject, long.slice(0, 200));

    const factFields = Array.from(
      { length: 15 },
      (_, index) => `field${index}`
    );
    const setback = createSetbackDetector({
      declarations: [
        {
          eventType: "health.changed",
          category: "setback",
          severity: "notable",
          magnitudeField: "healthLost",
          factFields,
        },
      ],
    });
    let setbackSignal: readonly LearningSignal[] = [];
    for (let index = 0; index < 5; index += 1) {
      setbackSignal = setback.onFact(
        eventFact(index, {
          eventId: `s${index}`,
          type: "health.changed",
          fields: {
            healthLost: index === 4 ? 100 : 10,
            ...Object.fromEntries(
              factFields.map((field) => [field, field])
            ),
          },
        }),
        context(index)
      );
    }
    assert.equal(setbackSignal.length, 1);
    assert.equal(setbackSignal[0]!.facts.magnitude, 100);
    assert.ok(Object.keys(setbackSignal[0]!.facts).length <= 16);
  });

  it("compares structured World values structurally", () => {
    const detector = createEffectRevertedDetector();
    const property = { propertyKey: "configuration" };
    const signals = [0, 2, 4].flatMap(at => {
      changeProperty(detector, at, { x: 1 }, { x: 2 }, { ...property, executionId: `e${at}` });
      return changeProperty(detector, at + 1, { x: 2 }, { x: 1 }, property);
    });
    assert.deepEqual(signals.map(signal => signal.facts.reverts), [3]);

    const cyclicLeft: Record<string, unknown> = {};
    cyclicLeft.self = cyclicLeft;
    const cyclicRight: Record<string, unknown> = {};
    cyclicRight.self = cyclicRight;
    assert.deepEqual(
      changeProperty(detector, 6, cyclicLeft, { x: 1 }, { ...property, executionId: "cyclic" }),
      []
    );
    assert.deepEqual(
      changeProperty(detector, 7, { x: 1 }, cyclicRight, property),
      []
    );
  });

  it("caps the number of tracked detector keys", () => {
    const recurring = createRecurringFailureDetector();
    for (let index = 0; index < 257; index += 1) {
      recurring.onFact(
        executionFact(0, {
          executionId: `e${index}`,
          skillRef: { ...REF_A, skillId: `s${index}` },
          runId: "r",
          status: "failed",
          worldChanged: false,
          errorCode: "code",
        }),
        context(0)
      );
    }
    const snapshot = recurring.snapshot!() as { entries: unknown[] };
    assert.equal(snapshot.entries.length, 256);
  });

  it("caps the emitted thrash pairs per Run", () => {
    const thrash = createSkillThrashDetector();
    let index = 0;
    for (let pair = 0; pair < 17; pair += 1) {
      const a = { ...REF_A, skillId: `a${pair}` };
      const b = { ...REF_B, skillId: `b${pair}` };
      for (const ref of [a, b, a, b]) {
        thrash.onFact(
          executionFact(index, {
            executionId: `e${index}`,
            skillRef: ref,
            runId: "r",
          }),
          context(index)
        );
        index += 1;
      }
    }
    const snapshot = thrash.snapshot!() as { runs: { emitted: string[] }[] };
    assert.equal(snapshot.runs[0]!.emitted.length, 16);
  });

  it("prunes detector state outside the online window", () => {
    const recurring = createRecurringFailureDetector();
    recurring.onFact(
      executionFact(0, {
        executionId: "e1",
        skillRef: REF_A,
        runId: "r",
        status: "failed",
        worldChanged: false,
        errorCode: "code",
      }),
      context(0)
    );
    recurring.onFact(
      executionFact(LEARNING_WINDOW_MS + MINUTE, {
        executionId: "e2",
        skillRef: REF_B,
        runId: "r",
        status: "failed",
        worldChanged: false,
        errorCode: "code",
      }),
      context(LEARNING_WINDOW_MS + MINUTE)
    );
    assert.equal(
      (recurring.snapshot!() as { entries: unknown[] }).entries.length,
      1
    );

    const thrash = createSkillThrashDetector();
    thrash.onFact(
      executionFact(0, {
        executionId: "t1",
        skillRef: REF_A,
        runId: "r1",
      }),
      context(0)
    );
    thrash.onFact(
      executionFact(LEARNING_WINDOW_MS + MINUTE, {
        executionId: "t2",
        skillRef: REF_B,
        runId: "r2",
      }),
      context(LEARNING_WINDOW_MS + MINUTE)
    );
    assert.equal(
      (thrash.snapshot!() as { runs: unknown[] }).runs.length,
      1
    );

    const effect = createEffectRevertedDetector();
    effect.onFact(
      worldFact(0, {
        subjectKey: "a",
        propertyKey: "p",
        previousValue: 0,
        value: 1,
      }),
      context(0)
    );
    effect.onFact(
      worldFact(LEARNING_WINDOW_MS + MINUTE, {
        subjectKey: "b",
        propertyKey: "p",
        previousValue: 0,
        value: 1,
      }),
      context(LEARNING_WINDOW_MS + MINUTE)
    );
    assert.equal(
      (effect.snapshot!() as { entries: unknown[] }).entries.length,
      1
    );
  });

  it("provides stable registrations and rejects malformed snapshots", () => {
    const registrations = createGenericLearningDetectorRegistrations();
    assert.deepEqual(
      registrations.map((entry) => entry.id),
      ["repeated-success-sequence", "recurring-failure", "repeated-preemption", "skill-thrash"]
    );
    const withWorld = createGenericLearningDetectorRegistrations({
      worldCapable: true,
    });
    assert.deepEqual(
      withWorld.map((entry) => entry.id),
      [
        "repeated-success-sequence",
        "recurring-failure",
        "repeated-preemption",
        "effect-reverted",
        "skill-thrash",
      ]
    );
    const withSetbacks = createGenericLearningDetectorRegistrations({
      worldCapable: true,
      setbacks: [
        { eventType: "player.died", category: "setback", severity: "severe" },
      ],
    });
    assert.deepEqual(
      withSetbacks.map((entry) => entry.id),
      [
        "repeated-success-sequence",
        "recurring-failure",
        "repeated-preemption",
        "effect-reverted",
        "skill-thrash",
        "setback",
      ]
    );
    assert.deepEqual(
      withSetbacks.map((entry) => entry.create("session").id),
      withSetbacks.map((entry) => entry.id)
    );

    const detectors = [
      createRepeatedSuccessSequenceDetector(),
      createRecurringFailureDetector(),
      createEffectRevertedDetector(),
      createSkillThrashDetector(),
      createSetbackDetector({ declarations: [] }),
    ];
    for (const detector of detectors) {
      assert.throws(() => detector.restore!(null), Error, detector.id);
      assert.throws(() => detector.restore!([]), Error, detector.id);
    }
  });

  it("detects non-adjacent recurring multi-skill workflows across interstitial steps and transient failures", () => {
    const detector = createRepeatedSuccessSequenceDetector();
    const refC = { ...REF_A, skillId: "torch" };
    const exec = (
      id: string,
      runId: string,
      skillRef: typeof REF_A,
      at: number,
      opts: { status?: "completed" | "failed"; worldChanged?: boolean } = {}
    ) =>
      detector.onFact(
        executionFact(at, {
          executionId: id,
          runId,
          skillRef,
          inputSignature: id,
          status: opts.status ?? "completed",
          worldChanged: opts.worldChanged ?? true,
        }),
        context(at)
      );

    const collected: LearningSignal[] = [
      // Cycle 1: A -> B across r1, r2
      ...exec("e1", "r1", REF_A, 1_000),
      ...exec("e2", "r2", REF_B, 2_000),
      // Interstitial unrelated step C in r3
      ...exec("e3", "r3", refC, 3_000),
      // Cycle 2: A -> B across r4, r5
      ...exec("e4", "r4", REF_A, 4_000),
      ...exec("e5", "r5", REF_B, 5_000),
      // Transient failure in r6 must not erase workflow history
      ...exec("e6", "r6", REF_B, 6_000, { status: "failed", worldChanged: false }),
      // Read-only / non-world-changing inspection in r7 must not break workflow
      ...exec("e7", "r7", refC, 7_000, { status: "completed", worldChanged: false }),
      // Cycle 3: A -> B across r8, r9
      ...exec("e8", "r8", REF_A, 8_000),
      ...exec("e9", "r9", REF_B, 9_000),
    ];

    const workflowSignal = collected.find(
      (entry) =>
        entry.kind === "repeated_success_sequence" &&
        entry.facts.pattern === "recurring_workflow"
    );
    assert.ok(workflowSignal !== undefined, "expected recurring_workflow signal");
    assert.equal(workflowSignal.facts.steps, "a -> b");
    assert.equal(workflowSignal.facts.sequenceLength, 2);
    assert.equal(workflowSignal.facts.repetitions, 3);
    assert.deepEqual(workflowSignal.relatedSkills, [REF_A, REF_B]);

    // Snapshot & restore round-trip preserves workflowHistory.
    const snap = detector.snapshot!();
    const restored = createRepeatedSuccessSequenceDetector();
    restored.restore!(snap);
    assert.deepEqual(restored.snapshot!(), snap);

    // 3-step non-adjacent workflow (A -> B -> C) across interstitial step & failure.
    const det3 = createRepeatedSuccessSequenceDetector();
    const refD = { ...REF_A, skillId: "eat" };
    const exec3 = (
      id: string,
      runId: string,
      skillRef: typeof REF_A,
      at: number,
      opts: { status?: "completed" | "failed"; worldChanged?: boolean } = {}
    ) =>
      det3.onFact(
        executionFact(at, {
          executionId: id,
          runId,
          skillRef,
          inputSignature: id,
          status: opts.status ?? "completed",
          worldChanged: opts.worldChanged ?? true,
        }),
        context(at)
      );
    const seq3Signals: LearningSignal[] = [
      ...exec3("t1", "w1", REF_A, 1_000),
      ...exec3("t2", "w2", REF_B, 2_000),
      ...exec3("t3", "w3", refC, 3_000),
      ...exec3("t4", "w4", refD, 4_000),
      ...exec3("t5", "w5", REF_A, 5_000),
      ...exec3("t6", "w6", REF_B, 6_000),
      ...exec3("t7", "w7", refC, 7_000),
      ...exec3("t8", "w8", refC, 8_000, { status: "failed", worldChanged: false }),
      ...exec3("t9", "w9", REF_A, 9_000),
      ...exec3("t10", "w10", REF_B, 10_000),
      ...exec3("t11", "w11", refC, 11_000),
    ];
    const wf3 = seq3Signals.find(
      (entry) =>
        entry.kind === "repeated_success_sequence" &&
        entry.facts.pattern === "recurring_workflow" &&
        entry.facts.sequenceLength === 3
    );
    assert.ok(wf3 !== undefined, "expected 3-step recurring_workflow signal");
    assert.equal(wf3.facts.steps, "a -> b -> torch");
    assert.equal(wf3.facts.repetitions, 3);
    assert.deepEqual(wf3.relatedSkills, [REF_A, REF_B, refC]);

    // Oversized run (> REPEATED_SEQUENCE_MAX steps) prunes its own entries from workflowHistory.
    const oversized = createRepeatedSuccessSequenceDetector();
    for (let i = 0; i < 7; i += 1) {
      oversized.onFact(
        executionFact(i * 1_000, {
          executionId: `ov-${i}`,
          runId: "r-big",
          skillRef: i % 2 === 0 ? REF_A : REF_B,
          inputSignature: `sig-${i}`,
          status: "completed",
          worldChanged: true,
        }),
        context(i * 1_000)
      );
    }
    const ovSnap = oversized.snapshot!() as { workflowHistory: unknown[] };
    assert.equal(
      ovSnap.workflowHistory.length,
      0,
      "oversized run must be pruned from workflowHistory"
    );

    // Malformed workflowHistory and runStepCount inputs fail closed on restore.
    const badSnapshots: readonly { readonly label: string; readonly payload: Record<string, unknown> }[] = [
      {
        label: "non-array workflowHistory",
        payload: { runId: null, steps: [], broken: false, window: [], workflowHistory: "bad" },
      },
      {
        label: "invalid workflowHistory entry",
        payload: { runId: null, steps: [], broken: false, window: [], workflowHistory: [{ skillKey: "" }] },
      },
      {
        label: "negative runStepCount",
        payload: { runId: null, steps: [], broken: false, window: [], runStepCount: -1 },
      },
      {
        label: "fractional runStepCount",
        payload: { runId: null, steps: [], broken: false, window: [], runStepCount: 1.5 },
      },
      {
        label: "invalid lastRunSkillKey",
        payload: { runId: null, steps: [], broken: false, window: [], lastRunSkillKey: "" },
      },
    ];
    for (const bad of badSnapshots) {
      const target = createRepeatedSuccessSequenceDetector();
      assert.throws(() => target.restore!(bad.payload), Error, bad.label);
    }
  });

  it("detects a 4-step multi-skill workflow across interstitial failures and read-only steps", () => {
    const detector = createRepeatedSuccessSequenceDetector();
    const refC: SkillRef = { ...REF_A, skillId: "c", contentHash: "hc" };
    const refD: SkillRef = { ...REF_A, skillId: "d", contentHash: "hd" };
    const refOther: SkillRef = { ...REF_A, skillId: "e", contentHash: "he" };
    const refRead: SkillRef = { ...REF_A, skillId: "inspect", contentHash: "hread" };
    const exec = (
      id: string,
      runId: string,
      skillRef: SkillRef,
      at: number,
      opts: { status?: ExecutionStatus; worldChanged?: boolean } = {}
    ): LearningSignal[] => [
      ...detector.onFact(
        executionFact(at, {
          executionId: id,
          runId,
          skillRef,
          inputSignature: id,
          status: opts.status ?? "completed",
          worldChanged: opts.worldChanged ?? true,
        }),
        context(at)
      ),
    ];
    const collected: LearningSignal[] = [
      ...exec("w1", "v1", REF_A, 1_000),
      ...exec("w2", "v2", REF_B, 2_000),
      ...exec("w3", "v3", refC, 3_000),
      ...exec("w4", "v4", refD, 4_000),
      // Transient failure between workflow repetitions.
      ...exec("w5", "v5", refOther, 5_000, { status: "failed", worldChanged: false }),
      ...exec("w6", "v6", REF_A, 6_000),
      ...exec("w7", "v7", REF_B, 7_000),
      ...exec("w8", "v8", refC, 8_000),
      ...exec("w9", "v9", refD, 9_000),
      // Read-only inspection between workflow repetitions.
      ...exec("w10", "v10", refRead, 10_000, { worldChanged: false }),
      ...exec("w11", "v11", REF_A, 11_000),
      ...exec("w12", "v12", REF_B, 12_000),
      ...exec("w13", "v13", refC, 13_000),
      ...exec("w14", "v14", refD, 14_000),
    ];
    // Earlier evaluations may emit shorter prefix snippets; the completed
    // workflow must be the last recurring_workflow and keep all four steps.
    const workflow = collected
      .filter(
        (entry) =>
          entry.kind === "repeated_success_sequence" &&
          entry.facts.pattern === "recurring_workflow"
      )
      .at(-1);
    assert.ok(workflow !== undefined, "expected a 4-step recurring_workflow");
    assert.equal(workflow.facts.sequenceLength, 4, "must not truncate to 2 steps");
    assert.equal(workflow.facts.steps, "a -> b -> c -> d");
    assert.equal(workflow.facts.repetitions, 3);
    assert.equal(workflow.facts.distinctSkills, 4);
    assert.equal(workflow.facts.distinctRuns, 3);
  });

  it("reports distinctSkills and distinctRuns across repeated-success patterns", () => {
    const cases: {
      name: string;
      feed: (detector: LearningDetector) => LearningSignal[];
      expected: {
        pattern?: string;
        sequenceLength: number;
        distinctSkills: number;
        distinctRuns?: number;
      };
    }[] = [
      {
        name: "single_skill_batch",
        feed: (detector) => {
          const signals: LearningSignal[] = [];
          for (let index = 1; index <= 4; index += 1) {
            signals.push(
              ...detector.onFact(
                executionFact(index * 1_000, {
                  executionId: `batch-${index}`,
                  runId: "batch-run",
                  skillRef: REF_A,
                  inputSignature: `slot-${index}`,
                }),
                context(index * 1_000)
              )
            );
          }
          return signals;
        },
        expected: {
          pattern: "single_skill_batch",
          sequenceLength: 1,
          distinctSkills: 1,
        },
      },
      {
        name: "cross_run_cycle",
        feed: (detector) =>
          [REF_A, REF_B, REF_A, REF_B, REF_A, REF_B].flatMap((ref, index) =>
            feedRun(detector, {
              runId: `cycle-${index}`,
              at: index * 10_000,
              signature: `cycle-sig-${index}`,
              refs: [ref],
            })
          ),
        expected: {
          pattern: "cross_run_cycle",
          sequenceLength: 2,
          distinctSkills: 2,
          distinctRuns: 6,
        },
      },
      {
        name: "within-run repeated sequence",
        feed: (detector) =>
          [0, 1, 2].flatMap((index) =>
            feedRun(detector, {
              runId: `same-${index}`,
              at: index * MINUTE,
              signature: "same",
              refs: [REF_A, REF_B],
            })
          ),
        expected: { sequenceLength: 2, distinctSkills: 2 },
      },
    ];
    for (const testCase of cases) {
      const signals = testCase.feed(createRepeatedSuccessSequenceDetector());
      const signal = signals.find((entry) => {
        if (entry.kind !== "repeated_success_sequence") return false;
        return testCase.expected.pattern === undefined
          ? entry.facts.pattern === undefined && entry.facts.steps === "a -> b"
          : entry.facts.pattern === testCase.expected.pattern;
      });
      assert.ok(signal !== undefined, testCase.name);
      assert.equal(
        signal.facts.sequenceLength,
        testCase.expected.sequenceLength,
        testCase.name
      );
      assert.equal(
        signal.facts.distinctSkills,
        testCase.expected.distinctSkills,
        testCase.name
      );
      if (testCase.expected.distinctRuns !== undefined) {
        assert.equal(
          signal.facts.distinctRuns,
          testCase.expected.distinctRuns,
          testCase.name
        );
      }
    }
  });

  it("keeps within-run workflows across read-only steps but breaks on failed or repeated no-op steps", () => {
    const refRead: SkillRef = { ...REF_A, skillId: "inspect", contentHash: "hread" };
    const cases: {
      name: string;
      steps: readonly {
        readonly ref: SkillRef;
        readonly status?: ExecutionStatus;
        readonly worldChanged?: boolean;
      }[];
      emits: boolean;
    }[] = [
      {
        name: "read-only inspection between mutating steps",
        steps: [
          { ref: REF_A },
          { ref: refRead, worldChanged: false },
          { ref: REF_B },
        ],
        emits: true,
      },
      {
        name: "failed step",
        steps: [
          { ref: REF_A },
          { ref: REF_B, status: "failed", worldChanged: false },
          { ref: REF_B },
        ],
        emits: false,
      },
      {
        name: "repeated no-op of the same skill",
        steps: [
          { ref: REF_A },
          { ref: REF_A, worldChanged: false },
          { ref: REF_B },
        ],
        emits: false,
      },
    ];
    for (const testCase of cases) {
      const detector = createRepeatedSuccessSequenceDetector();
      const signals: LearningSignal[] = [];
      for (let run = 0; run < 3; run += 1) {
        testCase.steps.forEach((step, index) => {
          signals.push(
            ...detector.onFact(
              executionFact(run * MINUTE + index, {
                executionId: `${testCase.name}-${run}-${index}`,
                runId: `run-${run}`,
                skillRef: step.ref,
                inputSignature: `step-${index}`,
                status: step.status ?? "completed",
                worldChanged: step.worldChanged ?? true,
              }),
              context(run * MINUTE + index)
            )
          );
        });
        signals.push(
          ...detector.onFact(
            sessionFact(run * MINUTE + 100, `run-${run}`),
            context(run * MINUTE + 100)
          )
        );
      }
      const repeated = signals.filter(
        (entry) =>
          entry.kind === "repeated_success_sequence" &&
          entry.facts.pattern === undefined
      );
      assert.equal(repeated.length > 0, testCase.emits, testCase.name);
    }
  });
});
