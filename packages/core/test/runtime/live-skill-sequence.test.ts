import assert from "node:assert/strict";
import test from "node:test";

import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  createControlledAdapter,
  createLiveComposition,
  createLiveSkillCatalog,
} from "../fixtures/live-skill-composition.ts";
import {
  createQueuedProvider,
  metadataValue,
  runWhenIdle,
  toolCall,
  toolResult,
  waitForTerminal,
} from "../fixtures/live-skill-test-helpers.ts";

test("a one-shot sequence dispatches steps without another model call", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq", "skill__sequence", {
        steps: [
          {
            id: "first",
            skill: catalog.baseRef,
            inputs: { target: "oak" },
          },
          {
            id: "second",
            skill: catalog.baseRef,
            inputs: {
              target: { $from: { step: "first", path: "result" } },
            },
            when: {
              step: "first",
              path: "result",
              cmp: "eq",
              value: "oak",
            },
          },
        ],
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe twice" },
    });
    const result = await toolResult(composition, session.id, "call_seq");
    assert.equal(
      result.metadata?.toolResultStatus,
      "completed",
      result.content ?? ""
    );
    const executionId = metadataValue(result, "externalExecutionId");
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId as string);
    const material = await composition.materialStore.findByExecutionId(
      executionId as string
    );
    assert.equal(material?.report.status, "completed");
    assert.deepEqual(
      material?.report.calls.map((call) => call.path),
      ["root/steps[0]", "root/steps[1]/then"]
    );
    assert.deepEqual(
      composition.adapter.invocations.map((call) => call.inputs.target),
      ["oak", "oak"]
    );
    // The receipt records each step's resolved inputs, not only its ref.
    assert.deepEqual(material?.report.calls[1]?.inputs, { target: "oak" });
    // One model call produced the sequence; the next saw its result. No model
    // call happened between the steps.
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("a tightened call budget fails before any step dispatches", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_budget", "skill__sequence", {
        steps: [
          { id: "first", skill: catalog.baseRef, inputs: { target: "oak" } },
          { id: "second", skill: catalog.baseRef, inputs: { target: "oak" } },
        ],
        limits: { maxCalls: 1 },
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence-budget",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "run a bounded sequence" },
    });
    const result = await toolResult(composition, session.id, "call_seq_budget");
    assert.equal(result.metadata?.toolResultStatus, "failed");
    assert.match(result.content ?? "", /budget_exceeded/);
    assert.equal(composition.adapter.invocations.length, 0);
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("a false step precondition stops the remaining steps", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_stop", "skill__sequence", {
        steps: [
          {
            id: "first",
            skill: catalog.baseRef,
            inputs: { target: "oak" },
          },
          {
            id: "second",
            skill: catalog.baseRef,
            inputs: {
              target: { $from: { step: "first", path: "result" } },
            },
            when: {
              step: "first",
              path: "result",
              cmp: "eq",
              value: "wrong",
            },
          },
        ],
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence-stop",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe once" },
    });
    const result = await toolResult(composition, session.id, "call_seq_stop");
    assert.equal(
      result.metadata?.toolResultStatus,
      "completed",
      result.content ?? ""
    );
    const executionId = metadataValue(result, "externalExecutionId");
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId as string);
    const material = await composition.materialStore.findByExecutionId(
      executionId as string
    );
    assert.equal(material?.report.status, "completed");
    assert.equal(material?.report.stopReason, "precondition_false");
    assert.deepEqual(
      material?.report.calls.map((call) => call.path),
      ["root/steps[0]"]
    );
    assert.deepEqual(material?.report.untriedPaths, [
      "root/steps[1]/then",
    ]);
    assert.equal(composition.adapter.invocations.length, 1);
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("skill__sequence honors session defaultSequenceOnError, per-call onError override, dynamic description, and invalid onError rejection", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly defaultSequenceOnError?: "stop" | "continue";
    readonly callOnError?: "stop" | "continue";
    readonly expectedDispatches: number;
    readonly expectedDefaultDescFragment: string;
  }> = [
    {
      label: "default stop halts after first failure",
      defaultSequenceOnError: undefined,
      callOnError: undefined,
      expectedDispatches: 1,
      expectedDefaultDescFragment: "Defaults to onError: 'stop'",
    },
    {
      label: "session default continue runs second step after first failure",
      defaultSequenceOnError: "continue",
      callOnError: undefined,
      expectedDispatches: 2,
      expectedDefaultDescFragment: "Defaults to onError: 'continue'",
    },
    {
      label: "per-call stop overrides session default continue",
      defaultSequenceOnError: "continue",
      callOnError: "stop",
      expectedDispatches: 1,
      expectedDefaultDescFragment: "Defaults to onError: 'continue'",
    },
    {
      label: "per-call continue overrides session default stop",
      defaultSequenceOnError: "stop",
      callOnError: "continue",
      expectedDispatches: 2,
      expectedDefaultDescFragment: "Defaults to onError: 'stop'",
    },
  ];

  for (const tc of cases) {
    const catalog = await createLiveSkillCatalog();
    const provider = createQueuedProvider();
    provider.push(
      toolResponse([
        toolCall("call_seq_policy", "skill__sequence", {
          ...(tc.callOnError === undefined ? {} : { onError: tc.callOnError }),
          steps: [
            { id: "first", skill: catalog.baseRef, inputs: { target: "oak" } },
            { id: "second", skill: catalog.baseRef, inputs: { target: "birch" } },
          ],
        }),
      ]),
      textResponse("done")
    );
    let dispatchCount = 0;
    const composition = await createLiveComposition({
      catalog,
      provider,
      shortActionWaitMs: 1_500,
      ...(tc.defaultSequenceOnError === undefined
        ? {}
        : { defaultSequenceOnError: tc.defaultSequenceOnError }),
      adapter: createControlledAdapter({
        invoke: async (request) => {
          dispatchCount += 1;
          if (dispatchCount === 1) {
            return {
              operationId: request.operationId,
              status: "failed",
              summary: "first failed",
              observedAt: 1_000,
              evidence: [],
              consumedEffects: [],
              effectsKnown: true,
              error: { code: "step_failed", message: "first failed" },
            };
          }
          return {
            operationId: request.operationId,
            status: "completed",
            summary: "second ok",
            observedAt: 1_001,
            evidence: [],
            consumedEffects: [],
            effectsKnown: true,
            outputs: { result: "birch" },
          };
        },
      }),
    });
    try {
      const session = await composition.runtime.createSession({
        worldSessionId: `world-seq-${tc.label}`,
      });
      await runWhenIdle(composition, {
        trigger: { type: "user_input", content: "run two steps" },
      });
      const firstRequestTools = provider.requests[0]?.tools ?? [];
      const seqTool = firstRequestTools.find((t) => t.name === "skill__sequence");
      assert.ok(seqTool, `${tc.label}: skill__sequence tool present`);
      assert.ok(
        seqTool.description.includes(tc.expectedDefaultDescFragment),
        `${tc.label}: description reflects active default (${seqTool.description})`
      );
      const result = await toolResult(composition, session.id, "call_seq_policy");
      const executionId = metadataValue(result, "externalExecutionId");
      assert.equal(typeof executionId, "string", tc.label);
      await waitForTerminal(composition, executionId as string);
      assert.equal(dispatchCount, tc.expectedDispatches, tc.label);
    } finally {
      await composition.shutdown();
    }
  }

  // Invalid onError value is rejected before dispatch.
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_bad_onerror", "skill__sequence", {
        onError: "retry",
        steps: [{ id: "first", skill: catalog.baseRef, inputs: { target: "oak" } }],
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-seq-bad-onerror",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "bad onError" },
    });
    const result = await toolResult(composition, session.id, "call_seq_bad_onerror");
    assert.equal(result.metadata?.toolResultStatus, "failed");
    assert.match(result.content ?? "", /onError/);
    assert.equal(composition.adapter.invocations.length, 0);
  } finally {
    await composition.shutdown();
  }
});
