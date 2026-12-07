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

test("skill__sequence defaults to optimistic onError continue so independent steps still run", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_opt", "skill__sequence", {
        steps: [
          { id: "bad", skill: catalog.baseRef, inputs: { target: "fail_me" } },
          {
            id: "dep",
            skill: catalog.baseRef,
            inputs: { target: { $from: { step: "bad", path: "result" } } },
          },
          { id: "good", skill: catalog.baseRef, inputs: { target: "oak" } },
        ],
      }),
    ]),
    textResponse("done"),
  );
  const adapter = createControlledAdapter({
    invoke: async (request) => {
      const target = String(request.inputs.target ?? "");
      if (target === "fail_me") {
        return {
          operationId: request.operationId,
          status: "failed",
          summary: "rejected fail_me",
          observedAt: 1_000,
          evidence: [{ ref: "ev:fail", kind: "observation", observedAt: 1_000 }],
          consumedEffects: [],
          effectsKnown: true,
          error: {
            code: "game_rejected_order",
            message: "rejected fail_me",
            retryable: false,
          },
        };
      }
      return {
        operationId: request.operationId,
        status: "completed",
        summary: `observed ${target}`,
        observedAt: 1_000,
        evidence: [{ ref: "ev:ok", kind: "observation", observedAt: 1_000 }],
        consumedEffects: [],
        effectsKnown: true,
        output: { result: target },
      };
    },
  });
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapter,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence-optimistic",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "run optimistic batch" },
    });
    const result = await toolResult(composition, session.id, "call_seq_opt");
    assert.equal(result.metadata?.toolResultStatus, "failed");
    assert.match(result.content ?? "", /succeeded \(1\/2\): \[good:/);
    assert.match(result.content ?? "", /failed \(1\/2\): \[bad:/);
    assert.deepEqual(
      adapter.invocations.map((call) => call.inputs.target),
      ["fail_me", "oak"],
    );
  } finally {
    await composition.shutdown();
  }
});

test("skill__sequence respects explicit onError stop and halts on the first failure", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_strict", "skill__sequence", {
        onError: "stop",
        steps: [
          { id: "bad", skill: catalog.baseRef, inputs: { target: "fail_me" } },
          { id: "good", skill: catalog.baseRef, inputs: { target: "oak" } },
        ],
      }),
    ]),
    textResponse("done"),
  );
  const adapter = createControlledAdapter({
    invoke: async (request) => {
      const target = String(request.inputs.target ?? "");
      if (target === "fail_me") {
        return {
          operationId: request.operationId,
          status: "failed",
          summary: "rejected fail_me",
          observedAt: 1_000,
          evidence: [{ ref: "ev:fail", kind: "observation", observedAt: 1_000 }],
          consumedEffects: [],
          effectsKnown: true,
          error: {
            code: "game_rejected_order",
            message: "rejected fail_me",
            retryable: false,
          },
        };
      }
      return {
        operationId: request.operationId,
        status: "completed",
        summary: `observed ${target}`,
        observedAt: 1_000,
        evidence: [{ ref: "ev:ok", kind: "observation", observedAt: 1_000 }],
        consumedEffects: [],
        effectsKnown: true,
        output: { result: target },
      };
    },
  });
  const composition = await createLiveComposition({
    catalog,
    provider,
    adapter,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence-strict",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "run strict batch" },
    });
    const result = await toolResult(composition, session.id, "call_seq_strict");
    assert.equal(result.metadata?.toolResultStatus, "failed");
    assert.deepEqual(
      adapter.invocations.map((call) => call.inputs.target),
      ["fail_me"],
    );
  } finally {
    await composition.shutdown();
  }
});
