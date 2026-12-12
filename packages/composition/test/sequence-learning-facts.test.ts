import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createGenericLearningDetectorRegistrations,
  type ExecutionFactData,
} from "@ludensagent/composition/learning-detectors";
import {
  createInMemoryLearningOpportunityStore,
  createLearningSignalHub,
  type LearningFact,
  type LearningOpportunity,
} from "@ludensagent/composition/learning-signals";
import {
  extractExecutionLearningFacts,
  type ExecutionLearningMaterial,
} from "@ludensagent/composition/session-service";

const START = Date.parse("2026-12-07T20:00:00.000Z");

const APPROACH: SkillRef = {
  namespace: "minecraft.java",
  skillId: "move.approach",
  version: "1.0.0",
  contentHash: "sha256:" + "1".repeat(64),
};
const ENGAGE: SkillRef = {
  namespace: "minecraft.java",
  skillId: "entity.engage",
  version: "1.0.0",
  contentHash: "sha256:" + "2".repeat(64),
};
const HOLD: SkillRef = {
  namespace: "minecraft.java",
  skillId: "item.hold",
  version: "1.0.0",
  contentHash: "sha256:" + "3".repeat(64),
};
const RECIPE: SkillRef = {
  namespace: "minecraft.java",
  skillId: "craft.recipe",
  version: "1.0.0",
  contentHash: "sha256:" + "4".repeat(64),
};
const SEQUENCE_ROOT: SkillRef = {
  namespace: "ludens.sequence",
  skillId: "seq-" + "a".repeat(32),
  version: "1.0.0",
  contentHash: "sha256:" + "f".repeat(64),
};

type LearningCall = ExecutionLearningMaterial["report"]["calls"][number];

function call(input: {
  path: string;
  callId: string;
  ref: SkillRef;
  status: string;
  inputs?: Readonly<Record<string, unknown>>;
  observedAt?: number;
  error?: { readonly code: string; readonly message: string };
}): LearningCall {
  return input;
}

function material(input: {
  root: SkillRef;
  inputs?: unknown;
  runId?: string;
  calls?: readonly LearningCall[];
}): ExecutionLearningMaterial {
  return {
    description: { root: input.root, inputs: input.inputs ?? {} },
    origin: input.runId === undefined ? null : { runId: input.runId },
    report: { calls: input.calls ?? [] },
  };
}

function dataOf(facts: readonly LearningFact[], index = 0): ExecutionFactData {
  return facts[index]!.data as ExecutionFactData;
}

describe("extractExecutionLearningFacts", () => {
  it("emits exactly one root fact for a non-sequence execution", () => {
    const facts = extractExecutionLearningFacts({
      executionId: "exec-root",
      material: material({
        root: RECIPE,
        inputs: { b: 1, a: { y: 2, x: [3] } },
        runId: "run-1",
        calls: [
          call({
            path: "root",
            callId: "c1",
            ref: RECIPE,
            status: "completed",
          }),
        ],
      }),
      status: "failed",
      statusErrorCode: "missing_ingredient",
      performedBy: "agent_tool",
      worldChanged: false,
      at: 9_000,
    });

    assert.equal(facts.length, 1);
    assert.deepEqual(facts[0], {
      source: "execution",
      at: 9_000,
      data: {
        executionId: "exec-root",
        skillRef: RECIPE,
        runId: "run-1",
        inputSignature: '{"a":{"x":[3],"y":2},"b":1}',
        status: "failed",
        performedBy: "agent_tool",
        worldChanged: false,
        errorCode: "missing_ingredient",
      },
    });
  });

  it("expands sequence steps in order with per-step status, world change, and error", () => {
    const at = 12_000;
    const facts = extractExecutionLearningFacts({
      executionId: "exec-seq",
      material: material({
        root: SEQUENCE_ROOT,
        inputs: { plan: "mine" },
        runId: "run-7",
        calls: [
          call({
            path: "root/steps[0]",
            callId: "s1",
            ref: APPROACH,
            status: "completed",
            inputs: { x: 1, y: 2 },
            observedAt: 100,
          }),
          call({
            path: "root/steps[1]",
            callId: "s2",
            ref: ENGAGE,
            status: "failed",
            inputs: { target: "cow" },
            observedAt: 200,
            error: { code: "target_out_of_range", message: "too far" },
          }),
          call({
            path: "root/steps[2]",
            callId: "s3",
            ref: HOLD,
            status: "completed",
            inputs: { item: "pickaxe" },
            observedAt: 300,
          }),
        ],
      }),
      status: "failed",
      statusErrorCode: "step_failed",
      performedBy: "agent_standing_order",
      worldChanged: true,
      at,
    });

    assert.equal(facts.length, 3);
    const data = facts.map((_, index) => dataOf(facts, index));
    // Every fact uses the observation time so detectors stay monotonic even
    // when adapter call timestamps arrive out of order.
    assert.deepEqual(
      facts.map((fact) => fact.at),
      [at, at, at]
    );
    assert.deepEqual(
      facts.map((fact) => fact.source),
      ["execution", "execution", "execution"]
    );
    assert.deepEqual(
      data.map((entry) => entry.executionId),
      ["exec-seq#s1", "exec-seq#s2", "exec-seq#s3"]
    );
    assert.deepEqual(
      data.map((entry) => entry.skillRef.skillId),
      ["move.approach", "entity.engage", "item.hold"]
    );
    assert.deepEqual(
      data.map((entry) => entry.status),
      ["completed", "failed", "completed"]
    );
    assert.deepEqual(
      data.map((entry) => entry.worldChanged),
      [true, false, true]
    );
    assert.deepEqual(
      data.map((entry) => entry.errorCode),
      [undefined, "target_out_of_range", undefined]
    );
    assert.deepEqual(
      data.map((entry) => entry.runId),
      ["run-7", "run-7", "run-7"]
    );
    assert.deepEqual(
      data.map((entry) => entry.inputSignature),
      ['{"x":1,"y":2}', '{"target":"cow"}', '{"item":"pickaxe"}']
    );
    assert.ok(
      data.every((entry) => entry.performedBy === "agent_standing_order")
    );
  });

  it("does not duplicate nested sub-calls", () => {
    const facts = extractExecutionLearningFacts({
      executionId: "exec-nested",
      material: material({
        root: SEQUENCE_ROOT,
        runId: "run-3",
        calls: [
          call({
            path: "root/steps[0]",
            callId: "s0",
            ref: APPROACH,
            status: "completed",
          }),
          call({
            path: "root/steps[0]/steps[0]",
            callId: "n0",
            ref: HOLD,
            status: "completed",
          }),
          call({
            path: "root/steps[0]/steps[1]",
            callId: "n1",
            ref: ENGAGE,
            status: "failed",
            error: { code: "nested_failure", message: "nested" },
          }),
        ],
      }),
      status: "failed",
      performedBy: "agent_tool",
      worldChanged: true,
      at: 4_000,
    });

    assert.equal(facts.length, 1);
    assert.equal(dataOf(facts).executionId, "exec-nested#s0");
    assert.equal(dataOf(facts).skillRef.skillId, "move.approach");
    assert.equal(dataOf(facts).status, "completed");
  });

  it("falls back to the root fact when a sequence reports no top-level terminal step", () => {
    const facts = extractExecutionLearningFacts({
      executionId: "exec-empty",
      material: material({
        root: SEQUENCE_ROOT,
        inputs: { plan: "mine" },
      }),
      status: "failed",
      statusErrorCode: "admission_rejected",
      performedBy: "agent_tool",
      worldChanged: false,
      at: 6_000,
    });

    assert.deepEqual(facts, [
      {
        source: "execution",
        at: 6_000,
        data: {
          executionId: "exec-empty",
          skillRef: SEQUENCE_ROOT,
          runId: "unknown",
          inputSignature: '{"plan":"mine"}',
          status: "failed",
          performedBy: "agent_tool",
          worldChanged: false,
          errorCode: "admission_rejected",
        },
      },
    ]);
  });

  const statusCases: readonly {
    readonly label: string;
    readonly status: string;
    readonly emitted: boolean;
  }[] = [
    { label: "completed step", status: "completed", emitted: true },
    { label: "failed step", status: "failed", emitted: true },
    { label: "cancelled step", status: "cancelled", emitted: true },
    { label: "unknown step", status: "unknown", emitted: false },
    { label: "rejected step", status: "rejected", emitted: false },
    { label: "derived marker", status: "derived", emitted: false },
  ];

  for (const testCase of statusCases) {
    it(`treats ${testCase.label} as ${testCase.emitted ? "terminal" : "non-terminal"}`, () => {
      const facts = extractExecutionLearningFacts({
        executionId: "exec-status",
        material: material({
          root: SEQUENCE_ROOT,
          inputs: { plan: "status" },
          runId: "run-status",
          calls: [
            call({
              path: "root/steps[0]",
              callId: "s1",
              ref: APPROACH,
              status: testCase.status,
              error:
                testCase.status === "failed"
                  ? { code: "step_error", message: "step failed" }
                  : undefined,
            }),
          ],
        }),
        status: "failed",
        statusErrorCode: "sequence_failed",
        performedBy: "agent_tool",
        worldChanged: true,
        at: 7_000,
      });

      assert.equal(facts.length, 1);
      if (testCase.emitted) {
        assert.equal(dataOf(facts).executionId, "exec-status#s1");
        assert.equal(dataOf(facts).status, testCase.status);
        assert.equal(dataOf(facts).skillRef.skillId, "move.approach");
      } else {
        assert.deepEqual(dataOf(facts).skillRef, SEQUENCE_ROOT);
        assert.equal(dataOf(facts).errorCode, "sequence_failed");
      }
    });
  }

  it("uses the step index when a top-level call has no callId", () => {
    const facts = extractExecutionLearningFacts({
      executionId: "exec-unnamed",
      material: material({
        root: SEQUENCE_ROOT,
        runId: "run-unnamed",
        calls: [
          call({
            path: "root/steps[0]",
            callId: "",
            ref: APPROACH,
            status: "completed",
          }),
          call({
            path: "root/steps[1]",
            callId: "",
            ref: ENGAGE,
            status: "completed",
          }),
        ],
      }),
      status: "completed",
      performedBy: "agent_tool",
      worldChanged: true,
      at: 8_000,
    });

    assert.deepEqual(
      facts.map((_, index) => dataOf(facts, index).executionId),
      ["exec-unnamed#step-0", "exec-unnamed#step-1"]
    );
  });
});

describe("sequence learning facts end-to-end", () => {
  it("surfaces a repeated multi-skill workflow instead of seq-* identities", async () => {
    const hub = createLearningSignalHub({
      clock: () => START,
      store: createInMemoryLearningOpportunityStore(),
      limits: { batchMax: 4, batchWindowMs: 0 },
    });
    for (const registration of createGenericLearningDetectorRegistrations()) {
      hub.registerDetector(registration);
    }

    const emitted: LearningOpportunity[] = [];
    const observe = async (facts: readonly LearningFact[]): Promise<void> => {
      for (const fact of facts) {
        emitted.push(...(await hub.observe("session-1", fact)));
      }
    };
    const observeSequence = async (
      executionId: string,
      runId: string,
      coordinates: readonly [number, number, number],
      at: number
    ): Promise<void> => {
      await observe(
        extractExecutionLearningFacts({
          executionId,
          material: material({
            root: SEQUENCE_ROOT,
            runId,
            calls: [
              call({
                path: "root/steps[0]",
                callId: "s1",
                ref: APPROACH,
                status: "completed",
                inputs: {
                  destination: { x: coordinates[0], z: coordinates[1] },
                },
              }),
              call({
                path: "root/steps[1]",
                callId: "s2",
                ref: ENGAGE,
                status: "completed",
                inputs: { target: "cow", reach: coordinates[2] },
              }),
            ],
          }),
          status: "completed",
          performedBy: "agent_tool",
          worldChanged: true,
          at,
        })
      );
    };

    await observeSequence("exec-1", "run-1", [10, 20, 3], START);
    // A transient failure between runs must not erase the workflow, mirroring
    // live runs where one sequence attempt fails before the pattern repeats.
    await observe(
      extractExecutionLearningFacts({
        executionId: "exec-failed",
        material: material({ root: RECIPE, runId: "run-failed" }),
        status: "failed",
        statusErrorCode: "interrupted",
        performedBy: "agent_tool",
        worldChanged: false,
        at: START + 1_000,
      })
    );
    await observeSequence("exec-2", "run-2", [30, 40, 4], START + 2_000);
    await observeSequence("exec-3", "run-3", [50, 60, 5], START + 3_000);

    const opportunities = [
      ...emitted,
      ...(await hub.list("session-1", { limit: 100 })),
    ];
    const workflow = opportunities.find(
      (entry) =>
        entry.kind === "repeated_success_sequence" &&
        (entry.facts.pattern === "recurring_workflow" ||
          entry.facts.pattern === "cross_run_cycle")
    );
    assert.ok(workflow !== undefined, "expected a repeated workflow opportunity");
    assert.equal(workflow.facts.distinctSkills, 2);
    assert.equal(workflow.facts.steps, "move.approach -> entity.engage");
    assert.deepEqual(
      (workflow.relatedSkills ?? []).map((ref) => ref.skillId).sort(),
      ["entity.engage", "move.approach"]
    );
    assert.ok(
      (workflow.relatedSkills ?? []).every(
        (ref) => ref.namespace !== "ludens.sequence" && !ref.skillId.startsWith("seq-")
      ),
      "sequence wrappers must not appear as learned skills"
    );
  });
});
